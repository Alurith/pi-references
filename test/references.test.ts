import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { CONFIG_DIR_NAME, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import extension from "../index.ts";
import { loadReferences, parseReferencesConfigText, isValidReferenceAlias } from "../src/config.ts";
import { addReferenceToConfig } from "../src/config-write.ts";
import { withFileLock } from "../src/file-lock.ts";
import { materializeGitReference } from "../src/git.ts";
import { resolveInsideRoot, resolveReferencePath } from "../src/resolve.ts";
import { expandReferencesInText } from "../src/transform.ts";
import { findReferenceTokens, parseReferenceQueryAtCursor } from "../src/tokenize.ts";
import type { ResolvedReference } from "../src/types.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;

  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-references-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("reference configuration", () => {
  it("rejects malformed roots and supports JSONC", () => {
    assert.throws(() => parseReferencesConfigText("[]"), /valid JSON object/);
    for (const value of ["null", "[]", "\"scalar\""]) {
      assert.throws(
        () => parseReferencesConfigText(`{"references": ${value}}`),
        /The "references" property must be an object/,
      );
    }
    const parsed = parseReferencesConfigText(`{
      // comment
      "references": { "docs": "./docs", },
    }`);
    assert.deepEqual(parsed.references, { docs: "./docs" });
  });

  it("normalizes shorthand and object references consistently", async () => {
    const root = await temporaryDirectory();
    const agentDir = join(root, "agent");
    const project = join(root, "project");
    const localDocs = join(project, "local-docs");
    const objectDocs = join(project, "object-docs");
    const existingRepositoryPath = join(project, "owner", "docs");
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(project, CONFIG_DIR_NAME), { recursive: true });
    await mkdir(localDocs, { recursive: true });
    await mkdir(objectDocs, { recursive: true });
    await mkdir(existingRepositoryPath, { recursive: true });
    await writeFile(
      join(project, CONFIG_DIR_NAME, "references.json"),
      JSON.stringify({
        references: {
          shorthandLocal: "./local-docs",
          shorthandGit: "owner/repo",
          existingRepository: "owner/docs",
          objectLocal: { path: "./object-docs", hidden: true, description: "Object docs" },
          objectGit: { repository: "owner/sdk", branch: "main", hidden: true, description: "SDK" },
          empty: "   ",
          ambiguous: { path: "./object-docs", repository: "owner/ambiguous" },
        },
      }),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const loaded = loadReferences(project);
    const byAlias = new Map(loaded.references.map((reference) => [reference.alias, reference]));

    assert.equal(byAlias.get("shorthandLocal")?.resolvedPath, localDocs);
    assert.equal(byAlias.get("shorthandLocal")?.hidden, false);
    assert.equal(byAlias.get("shorthandGit")?.repository, "owner/repo");
    assert.equal(byAlias.get("existingRepository")?.resolvedPath, existingRepositoryPath);
    assert.equal(byAlias.get("objectLocal")?.resolvedPath, objectDocs);
    assert.equal(byAlias.get("objectLocal")?.hidden, true);
    assert.equal(byAlias.get("objectLocal")?.description, "Object docs");
    assert.equal(byAlias.get("objectGit")?.repository, "owner/sdk");
    assert.equal(byAlias.get("objectGit")?.branch, "main");
    assert.equal(byAlias.get("objectGit")?.hidden, true);
    assert.equal(byAlias.get("objectGit")?.description, "SDK");
    assert.equal(byAlias.has("empty"), false);
    assert.equal(byAlias.has("ambiguous"), false);
    assert.match(loaded.warnings.join("\n"), /empty/);
    assert.match(loaded.warnings.join("\n"), /ambiguous/);
  });

  it("lets an invalid project alias shadow the global alias", async () => {
    const root = await temporaryDirectory();
    const agentDir = join(root, "agent");
    const project = join(root, "project");
    const globalDocs = join(root, "global-docs");
    await mkdir(agentDir, { recursive: true });
    await mkdir(globalDocs, { recursive: true });
    await mkdir(join(project, CONFIG_DIR_NAME), { recursive: true });
    await writeFile(join(agentDir, "references.json"), JSON.stringify({ references: { docs: "../global-docs" } }));
    await writeFile(join(project, CONFIG_DIR_NAME, "references.json"), JSON.stringify({ references: { docs: "./missing" } }));
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const untrusted = loadReferences(project, false);
    assert.equal(untrusted.references.find((reference) => reference.alias === "docs")?.resolvedPath, globalDocs);

    const trusted = loadReferences(project, true);
    assert.equal(trusted.references.some((reference) => reference.alias === "docs"), false);
    assert.match(trusted.warnings.join("\n"), /docs/);
  });

  it("validates references before writing and preserves the config on failure", async () => {
    const root = await temporaryDirectory();
    const project = join(root, "project");
    const docs = join(project, "docs");
    const configPath = join(project, CONFIG_DIR_NAME, "references.jsonc");
    await mkdir(docs, { recursive: true });
    await mkdir(join(project, CONFIG_DIR_NAME), { recursive: true });

    const request = { alias: "new", source: "./docs", scope: "project" as const };
    for (const raw of [
      '{"references": null}\n',
      '{"references": []}\n',
      '{"references": "scalar"}\n',
    ]) {
      await writeFile(configPath, raw);
      await assert.rejects(() => addReferenceToConfig(project, request), /references/);
      assert.equal(await readFile(configPath, "utf8"), raw);
    }

    const duplicateRaw = '{"references":{"docs":null}}\n';
    await writeFile(configPath, duplicateRaw);
    await assert.rejects(
      () => addReferenceToConfig(project, { ...request, alias: "docs" }),
      /already exists/,
    );
    assert.equal(await readFile(configPath, "utf8"), duplicateRaw);

    const raw = '{\r\n  // preserve this comment\r\n  "references": {}\r\n}\r\n';
    await writeFile(configPath, raw);
    const savedPath = await addReferenceToConfig(project, { ...request, alias: "toString" });
    assert.equal(savedPath, configPath);
    const saved = await readFile(configPath, "utf8");
    assert.match(saved, /preserve this comment/);
    assert.match(saved, /"toString"/);
    assert.match(saved, /\r\n/);
  });

  it("preserves concurrent additions and accepts a duplicate only once", async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, "docs"));
    const request = { source: "./docs", scope: "project" as const };
    const results = await Promise.all(["alpha", "beta"].map((alias) => addReferenceToConfig(root, { ...request, alias })));
    assert.equal(results[0], results[1]);
    assert.deepEqual(Object.keys(parseReferencesConfigText(await readFile(results[0], "utf8")).references!).sort(), ["alpha", "beta"]);
    const duplicates = await Promise.allSettled([0, 1].map(() => addReferenceToConfig(root, { ...request, alias: "same" })));
    assert.equal(duplicates.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = duplicates.find((result) => result.status === "rejected");
    assert.match(rejected?.reason?.message ?? "", /already exists/);
  });

  it("shares a config lock through symlinked directories and preserves JSONC precedence", async () => {
    const root = await temporaryDirectory();
    const linked = `${root}-link`;
    temporaryDirectories.push(linked);
    await symlink(root, linked);
    await mkdir(join(root, "docs"));
    await mkdir(join(root, CONFIG_DIR_NAME));
    const json = '{"references":{"original":{"path":"./docs"}}}\n';
    await writeFile(join(root, CONFIG_DIR_NAME, "references.json"), json);
    await writeFile(join(root, CONFIG_DIR_NAME, "references.jsonc"), '{\r\n // keep\r\n "references": {}\r\n}\r\n');
    const [path] = await Promise.all([
      addReferenceToConfig(root, { alias: "alpha", source: "./docs", scope: "project" }),
      addReferenceToConfig(linked, { alias: "beta", source: "./docs", scope: "project" }),
    ]);
    const raw = await readFile(path, "utf8");
    assert.deepEqual(Object.keys(parseReferencesConfigText(raw).references!).sort(), ["alpha", "beta"]);
    assert.match(raw, /keep/);
    assert.match(raw, /\r\n/);
    assert.equal(await readFile(join(root, CONFIG_DIR_NAME, "references.json"), "utf8"), json);
  });

  it("does not save a command cancelled while waiting for the config lock", async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, "docs"));
    await mkdir(join(root, CONFIG_DIR_NAME));
    const config = join(root, CONFIG_DIR_NAME, "references.jsonc");
    const original = '{"references":{}}\n';
    await writeFile(config, original);
    let release!: () => void;
    let entered!: () => void;
    const active = new Promise<void>((resolve) => { entered = resolve; });
    const owner = withFileLock(join(root, CONFIG_DIR_NAME, "references"), async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await active;
    const controller = new AbortController();
    const adding = addReferenceToConfig(root, { alias: "cancelled", source: "./docs", scope: "project" }, controller.signal);
    controller.abort();
    try { await assert.rejects(adding, { name: "AbortError" }); }
    finally { release(); await owner; }
    assert.equal(await readFile(config, "utf8"), original);
  });

  for (const boundary of ["before", "during"] as const) {
    it(`handles cancellation ${boundary} config publication without rollback`, async () => {
      const root = await temporaryDirectory();
      await mkdir(join(root, "docs"));
      await mkdir(join(root, CONFIG_DIR_NAME));
      const config = join(root, CONFIG_DIR_NAME, "references.jsonc");
      const original = '{"references":{}}\n';
      await writeFile(config, original);
      const controller = new AbortController();
      const originalWrite = fs.writeFile;
      const originalRename = fs.rename;
      if (boundary === "before") {
        fs.writeFile = async (...args) => {
          await originalWrite(...args);
          if (String(args[0]).includes(".references-write-")) controller.abort();
        };
      } else {
        fs.rename = async (...args) => {
          controller.abort();
          return originalRename(...args);
        };
      }
      syncBuiltinESMExports();
      try {
        const adding = addReferenceToConfig(root, { alias: "docs", source: "./docs", scope: "project" }, controller.signal);
        if (boundary === "before") {
          await assert.rejects(adding, { name: "AbortError" });
          assert.equal(await readFile(config, "utf8"), original);
        } else {
          assert.equal(await adding, config);
          assert.deepEqual(parseReferencesConfigText(await readFile(config, "utf8")).references, { docs: { path: "./docs" } });
        }
      } finally {
        fs.writeFile = originalWrite;
        fs.rename = originalRename;
        syncBuiltinESMExports();
      }
    });
  }

  it("preserves additions from separate processes", { timeout: 10000 }, async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, "docs"));
    const children = ["alpha", "beta"].map((alias) => {
      const script = `
        import { once } from 'node:events';
        import { addReferenceToConfig } from ${JSON.stringify(new URL("../src/config-write.ts", import.meta.url).href)};
        process.send('ready');
        await once(process, 'message');
        await addReferenceToConfig(${JSON.stringify(root)}, { alias: ${JSON.stringify(alias)}, source: './docs', scope: 'project' });
        process.disconnect();
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return { child, ready: once(child, "message"), exited: once(child, "exit") };
    });
    try {
      await Promise.all(children.map((child) => child.ready));
      for (const { child } of children) child.send("start");
      for (const child of children) assert.equal((await child.exited)[0], 0);
      const raw = await readFile(join(root, CONFIG_DIR_NAME, "references.jsonc"), "utf8");
      assert.deepEqual(Object.keys(parseReferencesConfigText(raw).references!).sort(), ["alpha", "beta"]);
    } finally {
      for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("accepts only aliases that tokenizer can represent", () => {
    assert.equal(isValidReferenceAlias("docs"), true);
    assert.equal(isValidReferenceAlias("docs.v2-1"), true);
    assert.equal(isValidReferenceAlias(".."), false);
    assert.equal(isValidReferenceAlias("docs!"), false);
    assert.equal(isValidReferenceAlias("../escape"), false);
  });
});

describe("extension integration", () => {
  it("loads through Pi's extension discovery loader", async () => {
    const root = await temporaryDirectory();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });

    const { extensions, errors } = await discoverAndLoadExtensions(
      [fileURLToPath(new URL("../index.ts", import.meta.url))],
      root,
      agentDir,
    );
    assert.deepEqual(errors, []);
    assert.equal(extensions.length, 1);
    assert.ok(extensions[0]?.commands.has("references"));
  });

  it("adds references as a replaceable system-prompt section", async () => {
    const root = await temporaryDirectory();
    const referenceRoot = await temporaryDirectory();
    await mkdir(join(root, CONFIG_DIR_NAME), { recursive: true });
    await writeFile(
      join(root, CONFIG_DIR_NAME, "references.json"),
      JSON.stringify({
        references: {
          docs: { path: referenceRoot, description: "Product docs" },
          sdk: { repository: "owner/sdk", description: "SDK source" },
        },
      }),
    );
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");

    type Handler = (event: any, ctx: any) => unknown;
    const handlers = new Map<string, Handler>();
    const statuses: Array<[string, string | undefined]> = [];
    let commandOptions: {
      getArgumentCompletions?: (prefix: string) => unknown;
      handler?: (args: string, ctx: any) => Promise<void>;
    } | undefined;
    const pi = {
      registerCommand(_name: string, options: typeof commandOptions) {
        commandOptions = options;
      },
      exec: async () => ({ code: 128, stdout: "", stderr: "clone failed" }),
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    extension(pi);

    assert.ok(commandOptions?.getArgumentCompletions);
    assert.deepEqual(commandOptions.getArgumentCompletions(""), [
      { value: "add", label: "add" },
      { value: "sync", label: "sync" },
      { value: "status", label: "status" },
    ]);
    assert.deepEqual(commandOptions.getArgumentCompletions("add "), [
      { value: "add --global", label: "--global" },
    ]);

    const sessionStart = handlers.get("session_start");
    assert.ok(sessionStart);
    sessionStart(
      { type: "session_start", reason: "startup" },
      {
        cwd: root,
        isProjectTrusted: () => true,
        ui: {
          addAutocompleteProvider() {},
          notify() {},
          setStatus(key: string, text: string | undefined) {
            statuses.push([key, text]);
          },
        },
      },
    );

    assert.ok(commandOptions?.handler);
    await commandOptions.handler("sync sdk", {
      signal: undefined,
      ui: {
        setStatus(key: string, text: string | undefined) {
          statuses.push([key, text]);
        },
        notify() {},
      },
    });
    assert.deepEqual(statuses.filter(([key]) => key === "pi-references"), [
      ["pi-references", "Syncing sdk…"],
      ["pi-references", undefined],
    ]);
    await commandOptions.handler("sync sdk", {
      signal: undefined,
      ui: { notify() {} },
    });

    const beforeAgentStart = handlers.get("before_agent_start");
    assert.ok(beforeAgentStart);
    const event: { systemPrompt: string; systemPromptOptions: { sections: Record<string, string> } } = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {} },
    };
    assert.equal(beforeAgentStart(event, {}), undefined);
    assert.match(event.systemPromptOptions.sections["pi-references"], /Available references:/);
    assert.match(event.systemPromptOptions.sections["pi-references"], /Product docs/);

    const customEvent = {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "test",
        content: "custom run",
        display: false,
        timestamp: 0,
      },
      systemPrompt: "base",
      systemPromptOptions: { sections: {} },
    } as any;
    assert.equal(beforeAgentStart(customEvent, {}), undefined);
    assert.match(customEvent.systemPromptOptions.sections["pi-references"], /Available references:/);
    assert.match(customEvent.systemPromptOptions.sections["pi-references"], /Product docs/);

    assert.deepEqual(commandOptions.getArgumentCompletions("sync s"), [
      { value: "sync sdk", label: "sdk", description: "SDK source" },
    ]);

    const sessionShutdown = handlers.get("session_shutdown");
    assert.ok(sessionShutdown);
    await sessionShutdown({}, {});
  });

  it("waits for previous session synchronizations before shutdown", async () => {
    const firstRoot = await temporaryDirectory();
    const secondRoot = await temporaryDirectory();
    const agentRoot = await temporaryDirectory();
    await mkdir(join(firstRoot, CONFIG_DIR_NAME), { recursive: true });
    await mkdir(join(secondRoot, CONFIG_DIR_NAME), { recursive: true });
    await writeFile(
      join(firstRoot, CONFIG_DIR_NAME, "references.json"),
      JSON.stringify({ references: { first: "owner/first" } }),
    );
    await writeFile(
      join(secondRoot, CONFIG_DIR_NAME, "references.json"),
      JSON.stringify({ references: { second: "owner/second" } }),
    );
    process.env.PI_CODING_AGENT_DIR = agentRoot;

    type Handler = (event: any, ctx: any) => unknown;
    const handlers = new Map<string, Handler>();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let markFirstStarted!: () => void;
    let markSecondStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const pi = {
      registerCommand() {},
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return () => {};
      },
      exec: async (_command: string, args: string[]) => {
        const repository = args.at(-2) ?? "";
        if (repository.includes("/first.git")) {
          markFirstStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return { code: 128, stdout: "", stderr: "first failed" };
        }
        if (repository.includes("/second.git")) {
          markSecondStarted();
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          return { code: 128, stdout: "", stderr: "second failed" };
        }
        return { code: 1, stdout: "", stderr: "unknown repository" };
      },
    } as unknown as ExtensionAPI;
    extension(pi);

    const sessionStart = handlers.get("session_start");
    const sessionShutdown = handlers.get("session_shutdown");
    assert.ok(sessionStart);
    assert.ok(sessionShutdown);
    const statuses: Array<string | undefined> = [];
    const sessionContext = (cwd: string) => ({
      cwd,
      isProjectTrusted: () => true,
      ui: {
        addAutocompleteProvider() {},
        notify() {},
        setStatus(_key: string, text: string | undefined) { statuses.push(text); },
      },
    });

    sessionStart({ type: "session_start", reason: "startup" }, sessionContext(firstRoot));
    await firstStarted;
    sessionStart({ type: "session_start", reason: "new" }, sessionContext(secondRoot));
    await secondStarted;
    assert.deepEqual(statuses, ["Preparing Git references…", undefined, "Preparing Git references…"]);

    let shutdownFinished = false;
    const shutdownPromise = sessionShutdown({}, {}) as Promise<void>;
    shutdownPromise.then(() => {
      shutdownFinished = true;
    });
    releaseSecond();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false);

    releaseFirst();
    await shutdownPromise;
    assert.equal(shutdownFinished, true);
    assert.deepEqual(statuses, ["Preparing Git references…", undefined, "Preparing Git references…", undefined]);
  });
});

describe("live reference lifecycle", () => {
  function harness(exec: ExtensionAPI["exec"] = async () => ({ code: 128, killed: false, truncated: false, stdout: "", stderr: "offline" })) {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    let command: any;
    let provider: any;
    let registrations = 0;
    const messages: string[] = [];
    const statuses: Array<string | undefined> = [];
    extension({
      exec,
      on(event: string, handler: any) { handlers.set(event, handler); },
      registerCommand(_name: string, options: any) { command = options; },
    } as unknown as ExtensionAPI);
    const context = (cwd: string, trusted = true) => ({
      cwd, signal: new AbortController().signal, isProjectTrusted: () => trusted,
      ui: {
        notify(message: string) { messages.push(message); },
        setStatus(key: string, text: string | undefined) {
          if (key === "pi-references-automatic") statuses.push(text);
        },
        addAutocompleteProvider(factory: any) {
          registrations++;
          provider = factory({ getSuggestions: async () => null, applyCompletion() {} });
        },
      },
    });
    return {
      handlers, messages, statuses, context,
      command: (args: string, ctx: any) => command.handler(args, ctx),
      async complete(args: string, cwd: string) {
        const native = new CombinedAutocompleteProvider([
          { name: "references", getArgumentCompletions: command.getArgumentCompletions },
        ], cwd);
        const line = `/references ${args}`;
        const suggestions = await native.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
        const item = suggestions?.items[0];
        assert.ok(suggestions && item);
        return native.applyCompletion([line], 0, line.length, item, suggestions.prefix).lines[0].trimEnd();
      },
      suggest: (text: string) => provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }),
      registrations: () => registrations,
    };
  }

  for (const pendingPrompt of [0, 1, 2]) {
    it(`cancels interactive addition at prompt ${pendingPrompt + 1} during shutdown`, { timeout: 2_000 }, async () => {
      const root = await temporaryDirectory();
      process.env.PI_CODING_AGENT_DIR = join(root, "agent");
      const f = harness();
      const base = f.context(root);
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let prompt = 0;
      let inputSignal: AbortSignal | undefined;
      const ctx = {
        ...base,
        hasUI: true,
        ui: {
          ...base.ui,
          async input(_title: string, _placeholder?: string, options?: { signal?: AbortSignal }) {
            if (prompt++ < pendingPrompt) return prompt === 1 ? "docs" : "./docs";
            inputSignal = options?.signal;
            entered();
            return new Promise<undefined>((resolve) => {
              if (inputSignal?.aborted) resolve(undefined);
              else inputSignal?.addEventListener("abort", () => resolve(undefined), { once: true });
            });
          },
        },
      };
      f.handlers.get("session_start")!({}, ctx);
      const command = f.command("", ctx);
      await started;
      await f.handlers.get("session_shutdown")!({}, ctx);
      await command;
      assert.equal(inputSignal?.aborted, true);
      await assert.rejects(readFile(join(root, CONFIG_DIR_NAME, "references.jsonc")), { code: "ENOENT" });
    });
  }

  it("applies local additions immediately and reports status arguments", async () => {
    const root = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    await mkdir(join(root, "docs"));
    const f = harness();
    const ctx = f.context(root);
    f.handlers.get("session_start")!({}, ctx);
    await f.command("status", ctx);
    assert.match(f.messages.at(-1)!, /No references configured/);
    await f.command("add docs ./docs", ctx);
    assert.doesNotMatch(f.messages.at(-1)!, /reload/i);
    assert.equal((await f.suggest("@doc")).items[0].value, "@docs");
    assert.equal((await f.handlers.get("input")!({ text: "@docs" }, ctx)).action, "transform");
    assert.equal(f.registrations(), 1);
    assert.equal(await f.complete("status d", root), "/references status docs");
    assert.equal(await f.complete("add --g", root), "/references add --global");
    await f.command("status docs", ctx);
    assert.match(f.messages.at(-1)!, /docs \| local \| path/);
    await f.command("status missing", ctx);
    assert.match(f.messages.at(-1)!, /Unknown reference/);
    for (const args of ["status docs extra", "status --unknown", 'status ""']) {
      await f.command(args, ctx);
      assert.match(f.messages.at(-1)!, /Usage: \/references status/);
    }
    await f.handlers.get("session_shutdown")!({}, ctx);
  });

  it("materializes a Git addition live and preserves its path when another reference is added", { timeout: 2_000 }, async () => {
    const root = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    await mkdir(join(root, "docs"));
    let clones = 0;
    let originChecks = 0;
    const f = harness(async (_command, args) => {
      let stdout = "";
      if (args[2] === "config") {
        originChecks++;
        stdout = await readFile(join(args[1], ".git", "config"), "utf8");
      }
      if (args[0] === "clone") {
        clones++;
        const target = args.at(-1)!;
        await mkdir(join(target, ".git"));
        await writeFile(join(target, ".git", "config"), "https://github.com/owner/sdk.git\n");
        await writeFile(join(target, "source.ts"), "source");
      }
      return { code: 0, killed: false, truncated: false, stdout, stderr: "" };
    });
    const ctx = f.context(root);
    f.handlers.get("session_start")!({}, ctx);
    await f.command("add sdk owner/sdk", ctx);
    const input = await f.handlers.get("input")!({ text: "@sdk/source.ts" }, ctx);
    assert.equal(input.action, "transform");
    assert.match(input.text, /source.ts \[resolved:/);
    assert.equal(f.statuses[0], "Preparing Git references…");
    if (f.statuses.at(-1) !== undefined) {
      await new Promise<void>((resolve) => {
        const setStatus = ctx.ui.setStatus;
        ctx.ui.setStatus = (key, text) => {
          setStatus(key, text);
          if (key === "pi-references-automatic" && text === undefined) {
            ctx.ui.setStatus = setStatus;
            resolve();
          }
        };
      });
    }
    assert.equal(f.statuses.at(-1), undefined);
    const checksBeforeCompletion = originChecks;
    assert.ok((await f.suggest("@sdk/")).items.some((item: any) => item.value === "@sdk/source.ts"));
    assert.ok((await f.suggest("@sdk/so")).items.some((item: any) => item.value === "@sdk/source.ts"));
    assert.equal(originChecks, checksBeforeCompletion);
    assert.equal((await f.handlers.get("input")!({ text: "@sdk/source.ts" }, ctx)).action, "transform");
    assert.equal(originChecks, checksBeforeCompletion + 1);
    const path = (await f.suggest("@sdk")).items[0].description;
    assert.match(path, /cache.*references/);
    await writeFile(join(root, CONFIG_DIR_NAME, "references.jsonc"), JSON.stringify({
      references: { sdk: { repository: "owner/sdk", description: "SDK source" } },
    }));
    await f.command("add docs ./docs", ctx);
    assert.equal((await f.suggest("@sdk/so")).items[0].value, "@sdk/source.ts");
    assert.equal(clones, 1);
    const sections: Record<string, string> = {};
    const beforeAgent = () => f.handlers.get("before_agent_start")!({ systemPromptOptions: { sections } }, ctx);
    beforeAgent();
    assert.ok(sections["pi-references"]?.includes(path));

    await writeFile(join(path, ".git", "config"), "https://github.com/owner/another-sdk.git\n");
    beforeAgent();
    assert.equal(sections["pi-references"], undefined);
    const suggestions = await f.suggest("@sdk/");
    assert.ok(!suggestions?.items.some((item: any) => item.value === "@sdk/source.ts"));
    assert.equal((await f.handlers.get("input")!({ text: "@sdk/source.ts" }, ctx)).action, "continue");
    await f.handlers.get("session_shutdown")!({}, ctx);
  });

  for (const source of ["input", "autocomplete", "sync"] as const) {
    it(`cancels and awaits active ${source} Git work`, async () => {
      const root = await temporaryDirectory();
      process.env.PI_CODING_AGENT_DIR = join(root, "agent");
      await mkdir(join(root, CONFIG_DIR_NAME));
      await writeFile(join(root, CONFIG_DIR_NAME, "references.json"), JSON.stringify({ references: { sdk: "owner/sdk" } }));
      let calls = 0;
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let activeSignal: AbortSignal | undefined;
      const f = harness(async (_command, _args, options) => {
        if (++calls === 1) return { code: 128, killed: false, truncated: false, stdout: "", stderr: "offline" };
        activeSignal = options?.signal;
        entered();
        await new Promise<void>((resolve) => { release = resolve; });
        return { code: 128, killed: false, truncated: false, stdout: "", stderr: "offline" };
      });
      const ctx = f.context(root);
      f.handlers.get("session_start")!({}, ctx);
      // The startup attempt owns the lock until the explicit request can retry.
      const operation = source === "input" ? f.handlers.get("input")!({ text: "@sdk" }, ctx)
        : source === "autocomplete" ? f.suggest("@sdk/") : f.command("sync sdk", ctx);
      await started;
      if (source !== "sync") assert.deepEqual(f.statuses, ["Preparing Git references…"]);
      let finished = false;
      const shutdown = f.handlers.get("session_shutdown")!({}, ctx).then(() => { finished = true; });
      assert.deepEqual(f.statuses, ["Preparing Git references…", undefined]);
      assert.equal(activeSignal?.aborted, true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(finished, false);
      release();
      await Promise.all([operation, shutdown]);
      assert.equal(finished, true);
      assert.deepEqual(f.statuses, ["Preparing Git references…", undefined]);
    });
  }

  it("does not activate additions in an untrusted project", async () => {
    const root = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    await mkdir(join(root, "docs"));
    const f = harness();
    const ctx = f.context(root, false);
    f.handlers.get("session_start")!({}, ctx);
    await f.command("add docs ./docs", ctx);
    assert.match(f.messages.at(-1)!, /Not active.*not trusted/);
    assert.equal(await f.suggest("@doc"), null);
    assert.deepEqual(await f.handlers.get("input")!({ text: "@docs" }, ctx), { action: "continue" });
    await f.handlers.get("session_shutdown")!({}, ctx);
  });

  it("tracks live Git additions through shutdown and drops stale autocomplete after session changes", async () => {
    const root = await temporaryDirectory();
    const next = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let gitSignal: AbortSignal | undefined;
    const f = harness(async (_command, _args, options) => {
      gitSignal = options?.signal;
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      return { code: 128, killed: false, truncated: false, stdout: "", stderr: "offline" };
    });
    const ctx = f.context(root);
    f.handlers.get("session_start")!({}, ctx);
    await f.command("add sdk owner/sdk main", ctx);
    await started;
    assert.equal(await f.complete("status s", root), "/references status sdk");
    assert.equal(await f.complete("sync s", root), "/references sync sdk");
    await f.command("status sdk", ctx);
    assert.match(f.messages.at(-1)!, /sync syncing/);
    const suggestions = f.suggest("@sdk/");
    f.handlers.get("session_start")!({}, f.context(next));
    assert.equal(gitSignal?.aborted, true);
    assert.equal(await suggestions, null);
    assert.equal(f.registrations(), 1);
    let finished = false;
    const shutdown = f.handlers.get("session_shutdown")!({}, ctx).then(() => { finished = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release();
    await shutdown;
    assert.equal(finished, true);
  });
});

describe("reference tokenization and path safety", () => {
  it("keeps dots in aliases and handles path punctuation", () => {
    const aliasToken = findReferenceTokens("@docs.v2.")[0];
    assert.equal(aliasToken?.alias, "docs.v2.");
    assert.equal(aliasToken?.token, "@docs.v2.");

    const pathToken = findReferenceTokens("@docs/file.ts,")[0];
    assert.equal(pathToken?.alias, "docs");
    assert.equal(pathToken?.rawPath, "/file.ts");
    assert.equal(pathToken?.trailing, ",");
    assert.deepEqual(findReferenceTokens("(@docs/file.ts,)")[0], {
      alias: "docs",
      rawPath: "/file.ts",
      token: "@docs/file.ts",
      trailing: ",)",
      start: 1,
      end: 16,
    });

    assert.deepEqual(parseReferenceQueryAtCursor("look at @docs/src/"), {
      aliasQuery: "docs",
      pathQuery: "src/",
      prefix: "@docs/src/",
    });

    assert.equal(findReferenceTokens("(<@docs/src>")[0]?.alias, "docs");
    assert.equal(findReferenceTokens("`@docs/src`")[0]?.rawPath, "/src");
    assert.deepEqual(parseReferenceQueryAtCursor("look at ，@docs/src/"), {
      aliasQuery: "docs",
      pathQuery: "src/",
      prefix: "@docs/src/",
    });
  });

  it("expands multiple references without shifting later offsets", async () => {
    const root = await temporaryDirectory();
    const docs = join(root, "docs");
    const sdk = join(root, "sdk");
    await mkdir(docs, { recursive: true });
    await mkdir(sdk, { recursive: true });

    const references: ResolvedReference[] = [
      { alias: "docs", kind: "local", resolvedPath: docs, hidden: false },
      { alias: "sdk", kind: "local", resolvedPath: sdk, hidden: false },
    ];
    assert.equal(
      expandReferencesInText("See @docs/file.ts and @sdk/index.ts.", new Map(references.map((reference) => [reference.alias, reference]))),
      `See @docs/file.ts [resolved: ${join(docs, "file.ts")}] and @sdk/index.ts [resolved: ${join(sdk, "index.ts")}].`,
    );
  });

  it("resolves relative, absolute, and home paths", () => {
    assert.equal(resolveReferencePath("/base", "docs"), join("/base", "docs"));
    assert.equal(resolveReferencePath("/base", "/tmp/docs"), "/tmp/docs");
    assert.equal(resolveReferencePath("/base", "~"), homedir());
    assert.equal(resolveReferencePath("/base", "~/docs"), join(homedir(), "docs"));
  });

  it("rejects lexical traversal and symlink escapes", async () => {
    const root = await temporaryDirectory();
    const outside = await temporaryDirectory();
    await symlink(outside, join(root, "external"));

    assert.equal(resolveInsideRoot(root, "../outside"), undefined);
    assert.equal(resolveInsideRoot(root, "external/secret.txt"), undefined);
    assert.equal(resolveInsideRoot(root, "missing/file.txt"), join(root, "missing", "file.txt"));
  });
});

describe("Git materialization", () => {
  it("does not expose a path after a failed clone", async () => {
    const root = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = root;
    const reference: ResolvedReference = {
      alias: "broken",
      kind: "git" as const,
      repository: "owner/missing",
      hidden: false,
    };
    const calls: string[][] = [];
    const pi = {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        return { code: 128, stdout: "", stderr: "clone failed" };
      },
    } as never;

    const warning = await materializeGitReference(pi, reference);
    assert.equal(warning, "clone failed");
    assert.equal(reference.resolvedPath, undefined);
    assert.equal(expandReferencesInText("@broken/src/index.ts", new Map([[reference.alias, reference]])), "@broken/src/index.ts");
    assert.equal(calls[0]?.includes("--"), true);
  });

  it("retries a shared Git operation after the first caller is aborted", async () => {
    const root = await temporaryDirectory();
    process.env.PI_CODING_AGENT_DIR = root;
    let releaseFirstClone!: () => void;
    let markFirstCloneStarted!: () => void;
    const firstCloneStarted = new Promise<void>((resolve) => {
      markFirstCloneStarted = resolve;
    });
    let cloneCount = 0;
    const calls: string[][] = [];
    const pi = {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        if (args[0] !== "clone") {
          return { code: 1, stdout: "", stderr: "" };
        }
        cloneCount++;
        if (cloneCount === 1) {
          markFirstCloneStarted();
          await new Promise<void>((resolve) => {
            releaseFirstClone = resolve;
          });
          return { code: 128, stdout: "", stderr: "clone failed" };
        }
        const tempDir = args.at(-1);
        assert.ok(tempDir);
        await mkdir(join(tempDir, ".git"), { recursive: true });
        return { code: 0, stdout: "", stderr: "" };
      },
    } as never;
    const first: ResolvedReference = {
      alias: "shared",
      kind: "git",
      repository: "owner/missing",
      hidden: false,
    };
    const second = { ...first };
    const controller = new AbortController();

    const firstOperation = materializeGitReference(pi, first, { signal: controller.signal });
    await firstCloneStarted;
    controller.abort();
    const secondOperation = materializeGitReference(pi, second);

    assert.equal(calls.filter((args) => args[0] === "clone").length, 1);
    releaseFirstClone();
    const [firstWarning, secondWarning] = await Promise.all([firstOperation, secondOperation]);
    assert.match(firstWarning ?? "", /abort/i);
    assert.equal(secondWarning, undefined);
    assert.equal(cloneCount, 2);
    assert.ok(second.resolvedPath);
  });
});
