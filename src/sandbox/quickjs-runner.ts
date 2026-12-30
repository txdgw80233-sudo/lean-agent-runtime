import { getQuickJS, type QuickJSWASMModule } from "quickjs-emscripten";
import { stableStringify } from "../ir/stable-json.js";
import type { RuntimeEvent } from "../ir/types.js";
import type { HandleStore } from "../shaper/handle-store.js";
import {
  type BusinessToolRegistry,
  SideEffectApprovalRequiredError,
  type ToolExecutionOptions,
} from "../tools/registry.js";

let cachedWasmModulePromise: Promise<QuickJSWASMModule> | null = null;

function getSharedQuickJS(): Promise<QuickJSWASMModule> {
  if (!cachedWasmModulePromise) {
    cachedWasmModulePromise = getQuickJS();
  }
  return cachedWasmModulePromise;
}

export interface SandboxExecutionOptions extends ToolExecutionOptions {
  /** Max memory in bytes inside QuickJS VM (default 32 MB) */
  memoryLimitBytes?: number;
  /** Max wall-clock timeout in ms (default 15,000 ms) */
  timeoutMs?: number;
  /** Max RPC sub-calls allowed per script execution (default 250) */
  maxRpcCalls?: number;
  onEvent?: (event: RuntimeEvent) => void;
}

export interface SandboxExecutionResult {
  returnValue: unknown;
  logs: string[];
  rpcCallCount: number;
  totalRawIntermediateBytes: number;
}

const GUEST_BOOTSTRAP_JS = `
(function() {
  const logs = [];
  globalThis.__logs = logs;
  globalThis.console = {
    log: (...args) => logs.push(args.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
    warn: (...args) => logs.push("[warn] " + args.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
    error: (...args) => logs.push("[error] " + args.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
  };

  function makeApiProxy(prefix) {
    return new Proxy(function() {}, {
      get(_target, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        const next = prefix ? prefix + "." + String(prop) : String(prop);
        return makeApiProxy(next);
      },
      apply(_target, _thisArg, argList) {
        const payload = JSON.stringify(argList[0] === undefined ? {} : argList[0]);
        return __host_call_tool(prefix, payload).then((raw) => JSON.parse(raw));
      }
    });
  }

  globalThis.api = makeApiProxy("");
  globalThis.handles = {
    get(handleId) {
      return __host_get_handle(String(handleId)).then((raw) => JSON.parse(raw));
    }
  };
})();
`;

/**
 * Isolated QuickJS WASM Micro-Sandbox for programmatic multi-tool orchestration (`exec_script`).
 *
 * - Zero file-system, process, or arbitrary network access.
 * - Supports true concurrent host RPCs (`await Promise.all([api.a(), api.b()])`) via a
 *   deterministic deferred-promise pump outside the WASM C stack.
 * - Intermediate multi-megabyte API payloads live and die inside QuickJS memory without
 *   ever touching the commercial LLM's billed token context.
 */
export class QuickJSSandboxRunner {
  private readonly registry: BusinessToolRegistry;
  private readonly handles: HandleStore;

  constructor(registry: BusinessToolRegistry, handles: HandleStore) {
    this.registry = registry;
    this.handles = handles;
  }

  async runScript(
    userScriptBody: string,
    opts: SandboxExecutionOptions = {}
  ): Promise<SandboxExecutionResult> {
    const QuickJS = await getSharedQuickJS();
    const runtime = QuickJS.newRuntime();
    const memoryLimit = opts.memoryLimitBytes ?? 32 * 1024 * 1024;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const maxRpcCalls = opts.maxRpcCalls ?? 250;
    const deadline = Date.now() + timeoutMs;

    runtime.setMemoryLimit(memoryLimit);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => Date.now() > deadline);

    const vm = runtime.newContext();

    let rpcCallCount = 0;
    let totalRawIntermediateBytes = 0;
    let fatalSideEffectError: SideEffectApprovalRequiredError | null = null;

    // Queue of host async tasks currently in flight + settled callbacks to drain outside WASM stack
    const inFlight = new Set<Promise<void>>();
    const settledQueue: Array<() => void> = [];
    // Track all deferred promises so unsettled ones (e.g. on Promise.all short-circuit or timeout)
    // have their internal resolve/reject handles disposed cleanly before JS_FreeRuntime.
    const pendingDeferreds = new Set<{ dispose: () => void; alive: boolean }>();

    try {
      // 1. Bridge `__host_call_tool(toolId, argsJson)`
      const callToolFn = vm.newFunction(
        "__host_call_tool",
        (toolIdHandle, argsJsonHandle) => {
          const toolId = vm.getString(toolIdHandle);
          const argsJson = vm.getString(argsJsonHandle);
          const deferred = vm.newPromise();
          pendingDeferreds.add(deferred);

          rpcCallCount++;
          if (rpcCallCount > maxRpcCalls) {
            const errObj = vm.newError(
              `Sandbox exceeded maxRpcCalls (${maxRpcCalls})`
            );
            deferred.reject(errObj);
            errObj.dispose();
            pendingDeferreds.delete(deferred);
            return deferred.handle;
          }

          let parsedArgs: unknown = {};
          try {
            parsedArgs = argsJson ? JSON.parse(argsJson) : {};
          } catch (e) {
            const errObj = vm.newError(`Invalid JSON args: ${String(e)}`);
            deferred.reject(errObj);
            errObj.dispose();
            pendingDeferreds.delete(deferred);
            return deferred.handle;
          }

          const p = this.registry
            .validateAndExecute(toolId, parsedArgs, opts)
            .then(({ result, sideEffect, durationMs }) => {
              const serialized = stableStringify(result ?? null);
              const bytes = Buffer.byteLength(serialized, "utf8");
              totalRawIntermediateBytes += bytes;
              opts.onEvent?.({
                type: "sandbox_rpc",
                toolId,
                sideEffect,
                durationMs,
                rawBytes: bytes,
              });

              settledQueue.push(() => {
                pendingDeferreds.delete(deferred);
                if (!vm.alive || !deferred.alive) return;
                const strHandle = vm.newString(serialized);
                deferred.resolve(strHandle);
                strHandle.dispose();
              });
            })
            .catch((err: unknown) => {
              if (err instanceof SideEffectApprovalRequiredError) {
                fatalSideEffectError = err;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              settledQueue.push(() => {
                pendingDeferreds.delete(deferred);
                if (!vm.alive || !deferred.alive) return;
                const errObj = vm.newError(message);
                deferred.reject(errObj);
                errObj.dispose();
              });
            })
            .finally(() => {
              inFlight.delete(p);
            });

          inFlight.add(p);
          return deferred.handle;
        }
      );
      vm.setProp(vm.global, "__host_call_tool", callToolFn);
      callToolFn.dispose();

      // 2. Bridge `__host_get_handle(handleId)`
      const getHandleFn = vm.newFunction(
        "__host_get_handle",
        (handleIdHandle) => {
          const handleId = vm.getString(handleIdHandle);
          const deferred = vm.newPromise();
          pendingDeferreds.add(deferred);
          try {
            const data = this.handles.getRaw(handleId);
            const serialized = stableStringify(data ?? null);
            settledQueue.push(() => {
              pendingDeferreds.delete(deferred);
              if (!vm.alive || !deferred.alive) return;
              const strHandle = vm.newString(serialized);
              deferred.resolve(strHandle);
              strHandle.dispose();
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            settledQueue.push(() => {
              pendingDeferreds.delete(deferred);
              if (!vm.alive || !deferred.alive) return;
              const errObj = vm.newError(msg);
              deferred.reject(errObj);
              errObj.dispose();
            });
          }
          return deferred.handle;
        }
      );
      vm.setProp(vm.global, "__host_get_handle", getHandleFn);
      getHandleFn.dispose();

      // 3. Install guest `api` proxy & `handles` helper
      const bootRes = vm.evalCode(GUEST_BOOTSTRAP_JS, "bootstrap.js");
      if (bootRes.error) {
        const dumped = vm.dump(bootRes.error);
        bootRes.error.dispose();
        throw new Error(`Sandbox bootstrap failed: ${JSON.stringify(dumped)}`);
      }
      bootRes.value.dispose();

      // 4. Wrap user script in an async IIFE returning JSON string for safe cross-boundary dump
      const wrappedCode = `(async () => {\n${userScriptBody}\n})()`;
      const evalRes = vm.evalCode(wrappedCode, "workflow_script.js");
      if (evalRes.error) {
        const errDump = vm.dump(evalRes.error);
        evalRes.error.dispose();
        throw new Error(
          `Script syntax/eval error: ${this.formatVmError(errDump)}`
        );
      }

      const mainPromiseHandle = evalRes.value;

      try {
        // 5. Event loop pump: drive QuickJS microtasks & host concurrent RPC promises
        while (true) {
          while (settledQueue.length > 0) {
            const settle = settledQueue.shift()!;
            settle();
          }

          const jobRes = runtime.executePendingJobs();
          if (jobRes.error) {
            const errDump = vm.dump(jobRes.error);
            jobRes.error.dispose();
            throw new Error(
              `Sandbox job error: ${this.formatVmError(errDump)}`
            );
          }

          if (fatalSideEffectError) {
            throw fatalSideEffectError;
          }

          const state = vm.getPromiseState(mainPromiseHandle);
          if (state.type === "fulfilled") {
            const returnValue = vm.dump(state.value);
            state.value.dispose();
            const logsHandle = vm.getProp(vm.global, "__logs");
            const logs = (vm.dump(logsHandle) as string[]) ?? [];
            logsHandle.dispose();

            return {
              returnValue,
              logs,
              rpcCallCount,
              totalRawIntermediateBytes,
            };
          }

          if (state.type === "rejected") {
            const errDump = vm.dump(state.error);
            state.error.dispose();
            if (fatalSideEffectError) {
              throw fatalSideEffectError;
            }
            throw new Error(
              `Script execution error: ${this.formatVmError(errDump)}`
            );
          }

          // Still pending: wait for settledQueue or inFlight host promises
          if (settledQueue.length > 0) {
            continue;
          }
          if (inFlight.size === 0) {
            throw new Error(
              "Script deadlocked on an unresolved Promise with no pending API calls."
            );
          }
          if (Date.now() > deadline) {
            throw new Error(`Script timed out after ${timeoutMs}ms.`);
          }

          await Promise.race(inFlight);
        }
      } finally {
        mainPromiseHandle.dispose();
      }
    } finally {
      for (const d of pendingDeferreds) {
        if (d.alive) {
          d.dispose();
        }
      }
      pendingDeferreds.clear();
      vm.dispose();
      runtime.dispose();
    }
  }

  private formatVmError(dumped: unknown): string {
    if (typeof dumped === "string") return dumped;
    if (dumped && typeof dumped === "object") {
      const rec = dumped as Record<string, unknown>;
      if (typeof rec.message === "string") {
        return rec.stack
          ? `${rec.message}\n${String(rec.stack)}`
          : rec.message;
      }
    }
    return JSON.stringify(dumped);
  }
}
