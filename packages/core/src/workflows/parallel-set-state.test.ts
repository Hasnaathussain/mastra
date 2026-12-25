import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage';
import { createWorkflow } from './create';
import { createStep } from './workflow';

const anySchema = z.any();
const stateSchema = z.object({
  count: z.number().optional(),
  flagged: z.boolean().optional(),
  tagged: z.boolean().optional(),
  extra: z.string().optional(),
  nested: z.object({ items: z.array(z.string()) }).optional(),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

async function runSteps(
  id: string,
  steps: any[],
  initialState: Record<string, unknown>,
  compose: 'parallel' | 'sequential' = 'parallel',
  storageVersion: 1 | 2 = 1,
) {
  const builder = createWorkflow({
    id,
    inputSchema: anySchema,
    outputSchema: anySchema,
    stateSchema,
    options: { storageVersion },
  });
  const workflow = (compose === 'parallel' ? builder.parallel(steps) : builder.then(steps[0]).then(steps[1])).commit();
  new Mastra({ workflows: { [id]: workflow }, storage: new InMemoryStore(), logger: false });
  return (await (
    await workflow.createRun()
  ).start({
    inputData: {},
    initialState,
    outputOptions: { includeState: true },
  })) as any;
}

describe('default engine: setState in parallel branches (#34561)', () => {
  it('keeps a sibling update when a branch spreads a stale state', async () => {
    const wrote = deferred();
    const mayReturn = deferred();

    const counter = createStep({
      id: 'counter',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await setState({ ...state, count: state.count + 1 });
        wrote.resolve();
        await mayReturn.promise;
        return {};
      },
    });
    const flagger = createStep({
      id: 'flagger',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        const stale = { ...state };
        await wrote.promise;
        mayReturn.resolve();
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        await setState({ ...stale, flagged: true });
        return { staleCount: stale.count };
      },
    });

    const result = await runSteps('parallel-setstate-sibling', [counter, flagger], { count: 0 });

    expect(result.status).toBe('success');
    expect(result.steps.flagger.output).toEqual({ staleCount: 0 });
    expect(result.state).toEqual({ count: 1, flagged: true });
  });

  it('applies an explicit deletion from a spreading branch without undoing a sibling', async () => {
    const wrote = deferred();
    const mayReturn = deferred();

    const tagger = createStep({
      id: 'tagger',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await setState({ ...state, count: 1, tagged: true });
        wrote.resolve();
        await mayReturn.promise;
        return {};
      },
    });
    const deleter = createStep({
      id: 'deleter',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        const stale = { ...state };
        await wrote.promise;
        mayReturn.resolve();
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        await setState({ ...stale, count: undefined, extra: 'yes' });
        return {};
      },
    });

    const result = await runSteps('parallel-setstate-delete', [tagger, deleter], { count: 0, flagged: false });

    expect(result.status).toBe('success');
    expect(Object.hasOwn(result.state, 'count')).toBe(false);
    expect(result.state).toEqual({ flagged: false, tagged: true, extra: 'yes' });
  });

  it('keeps both a sibling update and an in-place nested mutation spread into setState', async () => {
    const pushed = deferred();
    const wrote = deferred();

    const mutator = createStep({
      id: 'mutator',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        const stale = { ...state };
        state.nested.items.push('added');
        pushed.resolve();
        await wrote.promise;
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        await setState({ ...stale });
        return {};
      },
    });
    const counter = createStep({
      id: 'counter',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await pushed.promise;
        await setState({ ...state, count: 1 });
        wrote.resolve();
        return {};
      },
    });

    const result = await runSteps('parallel-setstate-nested', [mutator, counter], {
      count: 0,
      nested: { items: [] },
    });

    expect(result.status).toBe('success');
    expect(result.state).toEqual({ count: 1, nested: { items: ['added'] } });
  });

  it('keeps both updates on storage v2', async () => {
    const wrote = deferred();
    const mayReturn = deferred();

    const counter = createStep({
      id: 'counter',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ getState, setState }) => {
        const state = await getState();
        await setState({ ...state, count: 1 });
        wrote.resolve();
        await mayReturn.promise;
        return {};
      },
    });
    const flagger = createStep({
      id: 'flagger',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ getState, setState }) => {
        const stale = { ...(await getState()) };
        await wrote.promise;
        mayReturn.resolve();
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        await setState({ ...stale, flagged: true });
        return {};
      },
    });

    const result = await runSteps('parallel-setstate-v2', [counter, flagger], { count: 0 }, 'parallel', 2);

    expect(result.status).toBe('success');
    expect(result.state).toEqual({ count: 1, flagged: true });
  });

  it('preserves a branch reverting a key to its initial value across two setState calls', async () => {
    const wrote = deferred();
    const mayReturn = deferred();

    const sibling = createStep({
      id: 'sibling',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await setState({ ...state, count: 1 });
        wrote.resolve();
        await mayReturn.promise;
        return {};
      },
    });
    const reverter = createStep({
      id: 'reverter',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        const stale = { ...state };
        await setState({ ...stale, count: 5 });
        await wrote.promise;
        mayReturn.resolve();
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        await setState({ ...stale, count: 0 });
        return {};
      },
    });

    const result = await runSteps('parallel-setstate-revert', [sibling, reverter], { count: 0 });

    expect(result.status).toBe('success');
    expect(result.state).toEqual({ count: 0 });
  });

  it('still merges sequential setState calls', async () => {
    const first = createStep({
      id: 'first',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await setState({ ...state, count: 1 });
        return {};
      },
    });
    const second = createStep({
      id: 'second',
      inputSchema: anySchema,
      outputSchema: anySchema,
      stateSchema,
      execute: async ({ state, setState }) => {
        await setState({ ...state, flagged: true });
        return {};
      },
    });

    const result = await runSteps('sequential-setstate-control', [first, second], { count: 0 }, 'sequential');

    expect(result.status).toBe('success');
    expect(result.state).toEqual({ count: 1, flagged: true });
  });
});
