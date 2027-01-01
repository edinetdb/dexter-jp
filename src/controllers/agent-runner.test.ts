import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test';
import { AgentRunnerController } from './agent-runner.js';
import { InMemoryChatHistory } from '../utils/in-memory-chat-history.js';
import type { AgentConfig, AgentEvent, ApprovalDecision } from '../agent/types.js';

/**
 * Helper to create an AgentRunnerController with a change counter
 */
function createController(onChange?: () => void) {
  let changeCount = 0;
  const controller = new AgentRunnerController(
    { model: 'gpt-5.5', modelProvider: 'openai', maxIterations: 10 },
    new InMemoryChatHistory('gpt-5.5'),
    () => {
      changeCount++;
      onChange?.();
    },
  );
  return { controller, getChangeCount: () => changeCount };
}

describe('AgentRunnerController', () => {
  let runs: AgentConfig[];
  let mockAgentRunYielded: AgentEvent[] = [];

  beforeEach(() => {
    runs = [];
    mockAgentRunYielded = [];

    mock.module('../agent/agent.js', () => ({
      Agent: class MockAgent {
        static async create(config: AgentConfig) {
          runs.push(config);
          return new MockAgent(config);
        }

        constructor(private config: AgentConfig) {}

        async *run(): AsyncGenerator<AgentEvent> {
          // Capture the approval request function from config
          const requestApproval = this.config.requestToolApproval;
          if (requestApproval) {
            const promise = requestApproval({ tool: 'write_file', args: { path: '.dexter/RULES.md', content: 'test' } });
            await promise;
          }

          // Yield any configured events
          for (const event of mockAgentRunYielded) {
            yield event;
          }

          yield { type: 'done', answer: 'done', toolCalls: [], iterations: 1, totalTime: 100 };
        }
      },
    }));
  });

  afterEach(() => {
    mock.restore();
  });

  test('updates the active agent config for subsequent runs', () => {
    const controller = new AgentRunnerController(
      { model: 'gpt-5.5', modelProvider: 'openai', maxIterations: 10 },
      new InMemoryChatHistory('gpt-5.5'),
    );

    controller.updateAgentConfig({
      model: 'ollama:llama3.1',
      modelProvider: 'ollama',
    });

    expect(controller.currentConfig).toMatchObject({
      model: 'ollama:llama3.1',
      modelProvider: 'ollama',
      maxIterations: 10,
    });
  });

  describe('approval state', () => {
    test('sets pendingApproval when entering approval state', async () => {
      const { controller } = createController();

      expect(controller.pendingApproval).toBeNull();

      const runPromise = controller.runQuery('test query');

      // Wait a tick for the async agent.run() to start
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.pendingApproval).not.toBeNull();
      expect(controller.pendingApproval?.tool).toBe('write_file');
      expect(controller.pendingApproval?.args).toMatchObject({
        path: '.dexter/RULES.md',
        content: 'test',
      });

      // Clean up: deny to complete the run
      controller.respondToApproval('deny');
      await runPromise;
    });

    test('fires onChange when entering approval state', async () => {
      const { controller, getChangeCount } = createController();
      const initialCount = getChangeCount();

      const runPromise = controller.runQuery('test query');

      // Wait a tick for the async agent.run() to start
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(getChangeCount()).toBeGreaterThan(initialCount);

      // Clean up: deny to complete the run
      controller.respondToApproval('deny');
      await runPromise;
    });

    test('clears pendingApproval on allow-once', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.pendingApproval).not.toBeNull();

      controller.respondToApproval('allow-once');
      await runPromise;

      expect(controller.pendingApproval).toBeNull();
    });

    test('clears pendingApproval on deny', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.pendingApproval).not.toBeNull();

      controller.respondToApproval('deny');
      await runPromise;

      expect(controller.pendingApproval).toBeNull();
    });

    test('fires onChange when exiting approval state', async () => {
      const { controller, getChangeCount } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      const countAfterEnter = getChangeCount();

      controller.respondToApproval('allow-once');
      await runPromise;

      expect(getChangeCount()).toBeGreaterThan(countAfterEnter);
    });

    test('fires onChange when exiting approval state via deny', async () => {
      const { controller, getChangeCount } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      const countAfterEnter = getChangeCount();

      controller.respondToApproval('deny');
      await runPromise;

      expect(getChangeCount()).toBeGreaterThan(countAfterEnter);
    });
  });

  describe('cancelExecution', () => {
    test('a late done after interruption cannot submit queued prompts again', async () => {
      const { controller } = createController();
      const first = controller.runQuery('first');
      await Bun.sleep(0);
      expect(controller.pendingApproval).not.toBeNull();
      const queue = runs[0].messageQueue!;
      queue.enqueue({ text: 'follow-up', priority: 'next', enqueuedAt: Date.now(), source: 'cli' });

      controller.cancelExecution();
      await Bun.sleep(0);
      const queries = controller.history.map(item => item.query);
      // Let a regressed controller finish even if it started a second approval.
      controller.respondToApproval('deny');
      const result = await first;
      expect(queries).toEqual(['first']);
      expect(result).toBeUndefined();
      expect(controller.history[0].status).toBe('interrupted');
      expect(queue.isEmpty()).toBe(true);
    });

    test('finishing an interrupted run leaves the next approval cancellable', async () => {
      const { controller } = createController();
      const first = controller.runQuery('first');
      await Bun.sleep(0);
      controller.cancelExecution();
      const second = controller.runQuery('second');
      await first;
      await Bun.sleep(0);
      expect(controller.pendingApproval).not.toBeNull();
      controller.cancelExecution();
      await second;
      expect(runs[1].signal?.aborted).toBe(true);
      expect(controller.history.map(item => item.status)).toEqual(['interrupted', 'interrupted']);
    });

    test('an interrupted agent cannot reopen an approval or drain the next queue', async () => {
      const { controller } = createController();
      const first = controller.runQuery('first');
      await Bun.sleep(0);
      controller.cancelExecution();
      await first;
      const second = controller.runQuery('second');
      await Bun.sleep(0);
      const approval = controller.pendingApproval;
      runs[1].messageQueue!.enqueue({ text: 'third', priority: 'next', enqueuedAt: Date.now() });
      expect(runs[0].messageQueue!.dequeueAll()).toEqual([]);
      expect(runs[1].messageQueue!.length()).toBe(1);
      const late = runs[0].requestToolApproval!({ tool: 'write_file', args: {} });
      expect(controller.pendingApproval).toBe(approval);
      expect(await late).toBe('deny');
      controller.cancelExecution();
      await second;
    });

    test('normal completion still delivers queued input exactly once', async () => {
      const { controller } = createController();
      const first = controller.runQuery('first');
      await Bun.sleep(0);
      runs[0].messageQueue!.enqueue({ text: 'second', priority: 'next', enqueuedAt: Date.now() });
      controller.respondToApproval('allow-once');
      await Bun.sleep(0);
      controller.respondToApproval('allow-once');
      await first;
      expect(controller.history.map(item => item.query)).toEqual(['first', 'second']);
      expect(controller.history.map(item => item.status)).toEqual(['complete', 'complete']);
    });

    test('clears pendingApproval', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.pendingApproval).not.toBeNull();

      controller.cancelExecution();
      await runPromise;

      expect(controller.pendingApproval).toBeNull();
    });

    test('fires onChange', async () => {
      const { controller, getChangeCount } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      const countBeforeCancel = getChangeCount();

      controller.cancelExecution();
      await runPromise;

      expect(getChangeCount()).toBeGreaterThan(countBeforeCancel);
    });

    test('sets workingState to idle', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.workingState.status).toBe('approval');

      controller.cancelExecution();
      await runPromise;

      expect(controller.workingState.status).toBe('idle');
    });
  });

  describe('respondToApproval edge cases', () => {
    test('does nothing when no approval is pending', () => {
      const { controller, getChangeCount } = createController();
      const countBefore = getChangeCount();

      // Should not throw and should not fire onChange
      controller.respondToApproval('allow-once');

      expect(getChangeCount()).toBe(countBefore);
    });

    test('updates workingState to thinking on allow-once', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.workingState.status).toBe('approval');

      controller.respondToApproval('allow-once');
      await runPromise;

      // After run completes, workingState returns to idle
      expect(controller.workingState.status).toBe('idle');
    });

    test('keeps workingState idle on deny', async () => {
      const { controller } = createController();

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      controller.respondToApproval('deny');
      await runPromise;

      expect(controller.workingState.status).toBe('idle');
    });
  });

  describe('query-scoped bash session grants', () => {
    test('prunes bash: keys at the start of a new query, keeps file:write', async () => {
      const { controller } = createController();
      const grants: Set<string> = (controller as unknown as { sessionApprovedTools: Set<string> }).sessionApprovedTools;
      grants.add('bash:Bash(ls:*)');
      grants.add('file:write');

      const runPromise = controller.runQuery('test query');
      await new Promise(resolve => setTimeout(resolve, 10));

      // bash grant pruned at query start; file:write preserved.
      expect(grants.has('bash:Bash(ls:*)')).toBe(false);
      expect(grants.has('file:write')).toBe(true);

      controller.respondToApproval('deny');
      await runPromise;
    });
  });
});
