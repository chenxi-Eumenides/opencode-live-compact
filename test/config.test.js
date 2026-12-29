// 配置引擎单元测试：node:test + node:assert/strict，零外部依赖。
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  cloneDefaults,
  createConfigLoader,
  DEFAULT_CONFIG,
  defaultConfigPath,
  defaultStateDir,
  deriveConfigDirFromPluginUrl,
  loadConfig,
  mergeRawConfigs,
  projectConfigPath,
  resolveModelConfig,
  resolveOpenCodeConfigDir,
  resolveOpenCodeStateDir,
  stripJsonc,
} from "../src/config.js";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "opencode-live-compact-config-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir, name, content) {
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  return path;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("stripJsonc", () => {
  test("剥离行注释、块注释与尾随逗号，不破坏字符串内的 //、/* 和逗号", () => {
    const text = `{
      // 行注释
      "url": "https://example.com/a//b/c", /* 块注释 */
      "pattern": "a, ] // 字符串内的注释符号 /* 也不是注释",
      "escaped": "he said \\"// not comment\\" ok",
      "arr": [1, 2, 3,],
      "obj": { "x": 1, },
      "nested": {
        "a": "v", // 尾随注释
      },
    }`;
    const parsed = JSON.parse(stripJsonc(text));
    assert.equal(parsed.url, "https://example.com/a//b/c");
    assert.equal(parsed.pattern, "a, ] // 字符串内的注释符号 /* 也不是注释");
    assert.equal(parsed.escaped, 'he said "// not comment" ok');
    assert.deepEqual(parsed.arr, [1, 2, 3]);
    assert.deepEqual(parsed.obj, { x: 1 });
  });

  test("处理 BOM 与多行块注释（保留换行）", () => {
    const text = `\uFEFF{
      /* 第一行
         第二行 */
      "a": 1,
    }`;
    const parsed = JSON.parse(stripJsonc(text));
    assert.deepEqual(parsed, { a: 1 });
  });

  test("语法错误仍会抛错（不静默修复）", () => {
    assert.throws(() => JSON.parse(stripJsonc('{"a": 1 "b": 2}')), SyntaxError);
    assert.throws(() => stripJsonc('{"a": 1 /* 未闭合'), /未闭合的块注释/);
    assert.throws(() => stripJsonc(null), TypeError);
  });
});

describe("OpenCode 运行时路径与配置来源（不依赖自定义环境变量）", () => {
  test("defaultConfigPath 优先使用 ctx.paths.config > OPENCODE_CONFIG_DIR > pluginUrl 反推 > XDG_CONFIG_HOME", () => {
    assert.equal(
      defaultConfigPath({
        ctx: { paths: { config: "/tmp/ctx-config" } },
        pluginUrl: "file:///tmp/plugin-root/plugins/opencode-live-compact.js",
        env: { OPENCODE_CONFIG_DIR: "/tmp/host-config", XDG_CONFIG_HOME: "/tmp/xdg-config" },
      }),
      join("/tmp/ctx-config", "live-compact.jsonc"),
    );

    assert.equal(
      defaultConfigPath({
        pluginUrl: "file:///tmp/plugin-root/plugins/opencode-live-compact.js",
        env: { OPENCODE_CONFIG_DIR: "/tmp/host-config", XDG_CONFIG_HOME: "/tmp/xdg-config" },
      }),
      join("/tmp/host-config", "live-compact.jsonc"),
    );

    assert.equal(
      defaultConfigPath({
        pluginUrl: "file:///tmp/custom-opencode/plugins/opencode-live-compact.js",
        env: { XDG_CONFIG_HOME: "/tmp/xdg-config" },
      }),
      join("/tmp/custom-opencode", "live-compact.jsonc"),
    );

    assert.equal(
      defaultConfigPath({
        pluginUrl: "file:///tmp/custom-opencode/plugins/opencode-live-compact/index.js",
        env: { XDG_CONFIG_HOME: "/tmp/xdg-config" },
      }),
      join("/tmp/custom-opencode", "live-compact.jsonc"),
    );

    // npm 缓存或源码仓库路径不误判为 OpenCode 配置目录
    assert.equal(
      deriveConfigDirFromPluginUrl("file:///home/u/.cache/opencode/npm/pkg/plugins/index.js"),
      null,
    );
    assert.equal(
      deriveConfigDirFromPluginUrl("file:///home/u/repo/opencode-live-compact/src/index.js"),
      null,
    );
  });

  test("defaultConfigPath 回落到 XDG_CONFIG_HOME/opencode 与 homedir，且忽略自定义 OPENCODE_LIVE_COMPACT_CONFIG", () => {
    assert.equal(
      defaultConfigPath({
        OPENCODE_LIVE_COMPACT_CONFIG: "/tmp/ignored/live-compact.jsonc",
        XDG_CONFIG_HOME: "/tmp/xdg-config",
      }),
      join("/tmp/xdg-config", "opencode", "live-compact.jsonc"),
    );
    assert.equal(
      defaultConfigPath({}),
      join(homedir(), ".config", "opencode", "live-compact.jsonc"),
    );
    assert.equal(
      resolveOpenCodeConfigDir({ env: { OPENCODE_CONFIG_DIR: "  ", XDG_CONFIG_HOME: "/x" } }),
      join("/x", "opencode"),
    );
  });

  test("defaultStateDir 优先使用 ctx.paths.state/data > XDG_STATE_HOME/opencode，且忽略自定义 OPENCODE_LIVE_COMPACT_STATE_DIR", () => {
    assert.equal(
      defaultStateDir({
        ctx: { paths: { state: "/tmp/ctx-state" } },
        env: { XDG_STATE_HOME: "/tmp/xdg-state" },
      }),
      join("/tmp/ctx-state", "live-compact"),
    );
    assert.equal(
      defaultStateDir({
        ctx: { paths: { data: "/tmp/ctx-data" } },
        env: { XDG_STATE_HOME: "/tmp/xdg-state" },
      }),
      join("/tmp/ctx-data", "storage", "live-compact"),
    );
    assert.equal(
      defaultStateDir({
        OPENCODE_LIVE_COMPACT_STATE_DIR: "/tmp/ignored-custom-state",
        XDG_STATE_HOME: "/tmp/xdg-state",
      }),
      join("/tmp/xdg-state", "opencode", "live-compact"),
    );
    assert.equal(
      defaultStateDir({}),
      join(homedir(), ".local", "state", "opencode", "live-compact"),
    );
    assert.equal(
      resolveOpenCodeStateDir({ env: { XDG_STATE_HOME: "/tmp/xdg-state" } }),
      join("/tmp/xdg-state", "opencode"),
    );
  });

  test("loadConfig 跟随 OPENCODE_CONFIG_DIR 与 ctx.options（含 models 合并与 configPath）", () => {
    const cfgDir = makeTempDir();
    const wsDir = makeTempDir();
    const userPath = writeConfig(
      cfgDir,
      "live-compact.jsonc",
      `{
        "debug": false,
        "localCutKeepRounds": 5,
        "models": {
          "*deepseek*": { "localCut": false },
          "model-a": { "preset": "paper-v1", "debug": false },
        },
      }`,
    );
    const customPath = writeConfig(cfgDir, "alt.jsonc", '{ "localCutKeepRounds": 9 }');
    assert.ok(existsSync(userPath));
    assert.equal(projectConfigPath({ location: { directory: wsDir } }), join(wsDir, ".opencode", "live-compact.jsonc"));
    assert.equal(projectConfigPath({}), null);

    // 1. 跟随 OPENCODE_CONFIG_DIR
    const fromHostDir = loadConfig({ env: { OPENCODE_CONFIG_DIR: cfgDir } });
    assert.equal(fromHostDir.exists, true);
    assert.equal(fromHostDir.path, userPath);
    assert.equal(fromHostDir.config.localCutKeepRounds, 5);
    assert.deepEqual(fromHostDir.warnings, []);

    // 2. ctx.options 覆盖文件并按 pattern 合并 models
    const merged = loadConfig({
      env: { OPENCODE_CONFIG_DIR: cfgDir },
      ctx: {
        location: { directory: wsDir },
        options: {
          debug: true,
          models: {
            "model-a": { debug: true },
            "model-b": { enabled: false },
          },
        },
      },
    });
    assert.equal(merged.config.debug, true);
    assert.equal(merged.config.localCutKeepRounds, 5);
    assert.equal(merged.config.models["*deepseek*"].localCut, false);
    assert.equal(merged.config.models["model-a"].preset, "paper-v1");
    assert.equal(merged.config.models["model-a"].debug, true);
    assert.equal(merged.config.models["model-b"].enabled, false);
    assert.deepEqual(merged.warnings, []);

    // 3. ctx.options.configPath 可指定相对路径（相对 OpenCode 配置目录）且不产生未知字段告警
    const fromAlt = loadConfig({
      env: { OPENCODE_CONFIG_DIR: cfgDir },
      ctx: { options: { configPath: "alt.jsonc", debug: true } },
    });
    assert.equal(fromAlt.path, customPath);
    assert.equal(fromAlt.config.localCutKeepRounds, 9);
    assert.equal(fromAlt.config.debug, true);
    assert.deepEqual(fromAlt.warnings, []);
    assert.deepEqual(
      mergeRawConfigs({ a: 1, models: { x: { debug: false } } }, { b: 2, models: { x: { localCut: false } } }),
      { a: 1, b: 2, models: { x: { debug: false, localCut: false } } },
    );
  });

  test("*deepseek* 规则仅关闭 DeepSeek 模型 L2 小切，不影响其他模型", () => {
    const config = {
      ...cloneDefaults(),
      localCut: true,
      models: {
        "*deepseek*": { localCut: false },
      },
    };

    for (const ref of [
      { providerID: "magpie", id: "opencode-go/deepseek-v4.1-flash", variant: "high" },
      { providerID: "magpie", id: "opencode-go/deepseek-v4.1-flash", variant: "low" },
      { providerID: "magpie", id: "deepseek/deepseek-v4-flash" },
      { providerID: "deepseek", id: "deepseek-v4-flash" },
      "magpie/opencode-go/deepseek-v4.1-flash#max",
    ]) {
      const resolved = resolveModelConfig(config, ref);
      assert.equal(resolved.effective.localCut, false, `预期 ${JSON.stringify(ref)} 关闭 L2`);
      assert.equal(resolved.effective.ingressOffload, true);
      assert.equal(resolved.effective.stageFold, true);
      assert.deepEqual(resolved.matchedPatterns, ["*deepseek*"]);
    }

    for (const ref of [
      { providerID: "magpie", id: "agy-cli/gemini-4-neon", variant: "high" },
      { providerID: "magpie", id: "codex/gpt-6.3-astra" },
      "gateway/claude-sonnet-4",
    ]) {
      const resolved = resolveModelConfig(config, ref);
      assert.equal(resolved.effective.localCut, true, `预期 ${JSON.stringify(ref)} 保持开启 L2`);
      assert.deepEqual(resolved.matchedPatterns, []);
    }
  });
});

describe("默认配置与缺失文件", () => {
  test("DEFAULT_CONFIG 包含规格要求的全部默认值", () => {
    assert.deepEqual(DEFAULT_CONFIG, {
      enabled: true,
      debug: false,
      allowSubAgents: false,
      ingressOffload: true,
      localCut: true,
      stageFold: true,
      preset: "latest",
      foldConservatism: "auto",
      activeWorkHysteresis: 2,
      appendOnlyReasoningGuard: "auto",
      reserveTokens: "auto",
      priceRates: null,
      pricingCliffTokens: null,
      cacheWriteMultiplier: null,
      ingressMinTokens: 0,
      ingressExcludedTools: [],
      localCutStartTokens: "auto",
      localCutPressureTokens: "auto",
      localCutKeepRounds: 3,
      localCutKeepTokens: 0,
      localCutChunkMin: 1000,
      localCutMaxRewriteRatio: 8,
      localCutCutFailed: false,
      localCutFailedMin: 4000,
      localCutGuardUserSpans: "auto",
      localCutRequireBackup: true,
      stateDir: null,
      shadowMaxMb: 512,
      logMaxKb: 1024,
      models: {},
    });
    // cloneDefaults 返回独立深拷贝
    const a = cloneDefaults();
    a.ingressExcludedTools.push("x");
    a.models["foo"] = {};
    assert.deepEqual(DEFAULT_CONFIG.ingressExcludedTools, []);
    assert.deepEqual(DEFAULT_CONFIG.models, {});
  });

  test("配置文件不存在时返回默认配置且绝不创建文件", () => {
    const dir = makeTempDir();
    const path = join(dir, "not-exist.jsonc");
    const loaded = loadConfig({ configPath: path });
    assert.deepEqual(loaded.config, cloneDefaults());
    assert.equal(loaded.path, path);
    assert.equal(loaded.exists, false);
    assert.equal(loaded.mtimeMs, 0);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.error, undefined);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(dir) && dir.length > 0, true);
  });

  test("有效 JSONC 配置：字段生效、vnext 归一为 latest、记录 mtime", () => {
    const dir = makeTempDir();
    const path = writeConfig(
      dir,
      "valid.jsonc",
      `{
        // 全局
        "enabled": false,
        "debug": true,
        "allowSubAgents": true,
        "ingressOffload": false,
        "localCut": false,
        "stageFold": false,
        "preset": "vnext",
        "foldConservatism": 0.7,
        "activeWorkHysteresis": 4.5,
        "appendOnlyReasoningGuard": "on",
        "reserveTokens": 2048,
        "priceRates": [0.15, 0.003, 0.6],
        "pricingCliffTokens": 200000,
        "cacheWriteMultiplier": 1.25,
        "ingressMinTokens": 2000,
        "ingressExcludedTools": ["web_fetch", "custom_tool"],
        "localCutStartTokens": "25%",
        "localCutPressureTokens": 85000,
        "localCutKeepRounds": 5,
        "localCutKeepTokens": 1000,
        "localCutChunkMin": 2000,
        "localCutMaxRewriteRatio": 0,
        "localCutCutFailed": true,
        "localCutFailedMin": 8000,
        "localCutGuardUserSpans": 4,
        "localCutRequireBackup": false,
        "stateDir": "/tmp/lc-state",
        "shadowMaxMb": 128,
        "logMaxKb": 256,
        "models": {
          "deepseek-v4.1-flash": { "localCut": false },
        },
      }`,
    );
    const loaded = loadConfig({ configPath: path });
    assert.equal(loaded.exists, true);
    assert.deepEqual(loaded.warnings, []);
    assert.ok(loaded.mtimeMs > 0);
    const c = loaded.config;
    assert.equal(c.enabled, false);
    assert.equal(c.debug, true);
    assert.equal(c.allowSubAgents, true);
    assert.equal(c.ingressOffload, false);
    assert.equal(c.localCut, false);
    assert.equal(c.stageFold, false);
    assert.equal(c.preset, "latest"); // vnext 归一
    assert.equal(c.foldConservatism, 0.7);
    assert.equal(c.activeWorkHysteresis, 4.5);
    assert.equal(c.appendOnlyReasoningGuard, "on");
    assert.equal(c.reserveTokens, 2048);
    assert.deepEqual(c.priceRates, [0.15, 0.003, 0.6]);
    assert.equal(c.pricingCliffTokens, 200000);
    assert.equal(c.cacheWriteMultiplier, 1.25);
    assert.equal(c.ingressMinTokens, 2000);
    assert.deepEqual(c.ingressExcludedTools, ["web_fetch", "custom_tool"]);
    assert.equal(c.localCutStartTokens, "25%");
    assert.equal(c.localCutPressureTokens, 85000);
    assert.equal(c.localCutKeepRounds, 5);
    assert.equal(c.localCutKeepTokens, 1000);
    assert.equal(c.localCutChunkMin, 2000);
    assert.equal(c.localCutMaxRewriteRatio, 0);
    assert.equal(c.localCutCutFailed, true);
    assert.equal(c.localCutFailedMin, 8000);
    assert.equal(c.localCutGuardUserSpans, 4);
    assert.equal(c.localCutRequireBackup, false);
    assert.equal(c.stateDir, "/tmp/lc-state");
    assert.equal(c.shadowMaxMb, 128);
    assert.equal(c.logMaxKb, 256);
    assert.deepEqual(c.models, { "deepseek-v4.1-flash": { localCut: false } });
  });

  test("非法字段与未知字段写入 warnings 并回落默认值", () => {
    const dir = makeTempDir();
    const path = writeConfig(
      dir,
      "invalid.jsonc",
      `{
        "enabled": "yes",
        "preset": "bogus",
        "foldConservatism": 0,
        "activeWorkHysteresis": -1,
        "appendOnlyReasoningGuard": "maybe",
        "reserveTokens": -5,
        "priceRates": [0.1, 0.2, 0.5],
        "pricingCliffTokens": 1.5,
        "cacheWriteMultiplier": 0,
        "ingressMinTokens": -1,
        "ingressExcludedTools": ["ok", 42],
        "localCutStartTokens": 500,
        "localCutPressureTokens": "150%",
        "localCutKeepRounds": 1.2,
        "localCutKeepTokens": -3,
        "localCutChunkMin": 0,
        "localCutMaxRewriteRatio": -1,
        "localCutCutFailed": "false",
        "localCutFailedMin": 0,
        "localCutGuardUserSpans": -2,
        "localCutRequireBackup": 1,
        "stateDir": "",
        "shadowMaxMb": 0,
        "logMaxKb": -2,
        "someUnknownKey": true,
        "models": {
          "foo": { "localCut": "no", "unknownField": 1 },
          "bar": 5,
          "": { "debug": true },
          "baz": { "debug": true, "reserveTokens": "auto" },
        },
      }`,
    );
    const loaded = loadConfig({ configPath: path });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.error, undefined);
    assert.deepEqual(loaded.config, {
      ...cloneDefaults(),
      models: { baz: { debug: true, reserveTokens: "auto" } },
    });
    const w = loaded.warnings.join("\n");
    for (const field of [
      "enabled",
      "preset",
      "foldConservatism",
      "activeWorkHysteresis",
      "appendOnlyReasoningGuard",
      "reserveTokens",
      "priceRates",
      "pricingCliffTokens",
      "cacheWriteMultiplier",
      "ingressMinTokens",
      "ingressExcludedTools",
      "localCutStartTokens",
      "localCutPressureTokens",
      "localCutKeepRounds",
      "localCutKeepTokens",
      "localCutChunkMin",
      "localCutMaxRewriteRatio",
      "localCutCutFailed",
      "localCutFailedMin",
      "localCutGuardUserSpans",
      "localCutRequireBackup",
      "stateDir",
      "shadowMaxMb",
      "logMaxKb",
      '未知配置项 "someUnknownKey"',
      'models["foo"].localCut',
      'models["foo"].unknownField',
      "models[\"bar\"]",
      "空匹配键",
    ]) {
      assert.ok(w.includes(field), `warnings 应包含 ${field}，实际：\n${w}`);
    }
    // 边界：百分比字符串合法范围与整数下限
    writeConfig(
      dir,
      "valid-thresholds.jsonc",
      `{ "localCutStartTokens": "100%", "localCutPressureTokens": 1000 }`,
    );
    const loaded2 = loadConfig({ configPath: join(dir, "valid-thresholds.jsonc") });
    assert.deepEqual(loaded2.warnings, []);
    assert.equal(loaded2.config.localCutStartTokens, "100%");
    assert.equal(loaded2.config.localCutPressureTokens, 1000);
  });

  test("JSONC 解析失败：显式记录错误日志，返回默认配置 + error，不吞错", () => {
    const dir = makeTempDir();
    const path = writeConfig(dir, "broken.jsonc", '{ "enabled": true, "debug": }');
    const calls = [];
    const logger = {
      error(message, error) {
        calls.push({ message, error });
      },
    };
    const loaded = loadConfig({ configPath: path, logger });
    assert.equal(loaded.exists, true);
    assert.ok(loaded.mtimeMs > 0);
    assert.deepEqual(loaded.config, cloneDefaults());
    assert.ok(loaded.error instanceof Error);
    assert.match(loaded.error.message, /JSONC 解析失败/);
    assert.ok(loaded.warnings.length > 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0].message, /JSONC 解析失败/);
    assert.equal(calls[0].error, loaded.error);
  });

  test("无 logger 时解析错误写入 process.stderr", () => {
    const dir = makeTempDir();
    const path = writeConfig(dir, "broken-stderr.jsonc", '{ "enabled": }');
    const originalWrite = process.stderr.write;
    let captured = "";
    process.stderr.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    try {
      const loaded = loadConfig({ configPath: path });
      assert.ok(loaded.error instanceof Error);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.match(captured, /JSONC 解析失败/);
    assert.match(captured, /\[opencode-live-compact\]/);
  });

  test("配置根节点不是对象时报错并回落默认配置", () => {
    const dir = makeTempDir();
    const path = writeConfig(dir, "array-root.jsonc", "[1, 2, 3]");
    const calls = [];
    const loaded = loadConfig({
      configPath: path,
      logger: { error: (...args) => calls.push(args) },
    });
    assert.deepEqual(loaded.config, cloneDefaults());
    assert.ok(loaded.error instanceof Error);
    assert.match(loaded.error.message, /根节点必须是 JSON 对象/);
    assert.equal(calls.length, 1);
  });
});

describe("resolveModelConfig：模型标识解析与覆盖优先级", () => {
  function loadModelsConfig(models) {
    const dir = makeTempDir();
    const path = writeConfig(dir, "models.jsonc", JSON.stringify({ models }));
    return loadConfig({ configPath: path });
  }

  test("解析对象与字符串 modelRef，返回规范标识", () => {
    const loaded = loadModelsConfig({
      "*": { debug: true },
    });

    const fromFullString = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(fromFullString.providerID, "gateway");
    assert.equal(fromFullString.modelID, "opencode-go/deepseek-v4.1-flash");
    assert.equal(fromFullString.variant, "high");
    assert.equal(
      fromFullString.modelKey,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );

    const fromModelString = resolveModelConfig(
      loaded.config,
      "opencode-go/deepseek-v4.1-flash",
    );
    assert.equal(fromModelString.providerID, "");
    assert.equal(fromModelString.modelID, "opencode-go/deepseek-v4.1-flash");
    assert.equal(fromModelString.variant, "");
    assert.equal(fromModelString.modelKey, "opencode-go/deepseek-v4.1-flash");

    const fromObject = resolveModelConfig(loaded.config, {
      providerID: "gateway",
      id: "opencode-go/deepseek-v4.1-flash",
      variant: "low",
    });
    assert.equal(fromObject.providerID, "gateway");
    assert.equal(fromObject.modelID, "opencode-go/deepseek-v4.1-flash");
    assert.equal(fromObject.variant, "low");
    assert.equal(
      fromObject.modelKey,
      "gateway/opencode-go/deepseek-v4.1-flash#low",
    );
    // 未命中任何精确规则，只命中 "*" 通配
    assert.deepEqual(fromFullString.matchedPatterns, ["*"]);
    assert.equal(fromFullString.effective.debug, true);
    // effective 不含 models 字段
    assert.equal("models" in fromFullString.effective, false);
  });

  test("完整优先级：全局 < 泛通配 < 细通配 < bare < modelID < fullKey < fullVariantKey", () => {
    const loaded = loadModelsConfig({
      "*": { shadowMaxMb: 1 },
      "gateway/*": { shadowMaxMb: 2 },
      "*deepseek*": { shadowMaxMb: 3 },
      "deepseek-v4.1-flash": { shadowMaxMb: 4 },
      "opencode-go/deepseek-v4.1-flash": { shadowMaxMb: 5 },
      "gateway/opencode-go/deepseek-v4.1-flash": { shadowMaxMb: 6 },
      "gateway/opencode-go/deepseek-v4.1-flash#high": { shadowMaxMb: 7 },
    });
    assert.deepEqual(loaded.warnings, []);

    const result = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    // 通配符按非 * 字符数升序：* (0) < gateway/* (8) < *deepseek* (10)
    assert.deepEqual(result.matchedPatterns, [
      "*",
      "gateway/*",
      "*deepseek*",
      "deepseek-v4.1-flash",
      "opencode-go/deepseek-v4.1-flash",
      "gateway/opencode-go/deepseek-v4.1-flash",
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    ]);
    assert.equal(result.effective.shadowMaxMb, 7);

    // 去掉 fullVariantKey 规则后，由 fullKey 生效
    const loadedWithoutVariant = loadModelsConfig({
      "*": { shadowMaxMb: 1 },
      "gateway/*": { shadowMaxMb: 2 },
      "*deepseek*": { shadowMaxMb: 3 },
      "deepseek-v4.1-flash": { shadowMaxMb: 4 },
      "opencode-go/deepseek-v4.1-flash": { shadowMaxMb: 5 },
      "gateway/opencode-go/deepseek-v4.1-flash": { shadowMaxMb: 6 },
    });
    const r2 = resolveModelConfig(
      loadedWithoutVariant.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(r2.effective.shadowMaxMb, 6);
    assert.deepEqual(r2.matchedPatterns, [
      "*",
      "gateway/*",
      "*deepseek*",
      "deepseek-v4.1-flash",
      "opencode-go/deepseek-v4.1-flash",
      "gateway/opencode-go/deepseek-v4.1-flash",
    ]);

    // 只给 bareModelID，任何 variant / provider 下都命中
    const loadedBareOnly = loadModelsConfig({
      "deepseek-v4.1-flash": { shadowMaxMb: 4 },
    });
    const r3 = resolveModelConfig(
      loadedBareOnly.config,
      { providerID: "other", id: "vendor/deepseek-v4.1-flash", variant: "max" },
    );
    assert.equal(r3.effective.shadowMaxMb, 4);
    assert.deepEqual(r3.matchedPatterns, ["deepseek-v4.1-flash"]);

    // fullVariantKey 规则只匹配对应 variant，且大小写不敏感
    const loadedVariant = loadModelsConfig({
      "GATEWAY/OpenCode-Go/DeepSeek-V4.1-Flash#HIGH": { debug: true },
    });
    const hit = resolveModelConfig(
      loadedVariant.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(hit.effective.debug, true);
    assert.deepEqual(hit.matchedPatterns, [
      "GATEWAY/OpenCode-Go/DeepSeek-V4.1-Flash#HIGH",
    ]);
    const miss = resolveModelConfig(
      loadedVariant.config,
      "gateway/opencode-go/deepseek-v4.1-flash#low",
    );
    assert.equal(miss.effective.debug, false);
    assert.deepEqual(miss.matchedPatterns, []);
  });

  test("通配符匹配 fullVariantKey / fullKey / modelID / bareModelID", () => {
    const loaded = loadModelsConfig({
      "*#high": { activeWorkHysteresis: 9 },
      "opencode-go/*": { localCutKeepRounds: 1 },
      "deepseek-*-flash": { localCutChunkMin: 1500 },
    });

    const result = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(result.effective.activeWorkHysteresis, 9);
    assert.equal(result.effective.localCutKeepRounds, 1);
    assert.equal(result.effective.localCutChunkMin, 1500);
    // 三条通配均命中；按非 * 字符数升序应用
    // "opencode-go/*" = 12, "*#high" = 5, "deepseek-*-flash" = 16
    assert.deepEqual(result.matchedPatterns, [
      "*#high",
      "opencode-go/*",
      "deepseek-*-flash",
    ]);

    const noVariant = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash",
    );
    assert.equal(noVariant.effective.activeWorkHysteresis, 2);
    assert.equal(noVariant.effective.localCutKeepRounds, 1);
  });

  test("单独对某模型关闭 localCut、覆盖 priceRates / foldConservatism，其他模型不受影响", () => {
    const loaded = loadModelsConfig({
      "deepseek-v4.1-flash": {
        localCut: false,
        foldConservatism: "light",
        priceRates: [0.15, 0.003, 0.6],
      },
      "qwen3-coder": {
        foldConservatism: 0.4,
        priceRates: [1.2, 0.05, 3.6],
      },
    });

    const ds = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(ds.effective.localCut, false);
    assert.equal(ds.effective.stageFold, true);
    assert.equal(ds.effective.foldConservatism, "light");
    assert.deepEqual(ds.effective.priceRates, [0.15, 0.003, 0.6]);

    const qwen = resolveModelConfig(loaded.config, "gateway/qwen3-coder");
    assert.equal(qwen.effective.localCut, true);
    assert.equal(qwen.effective.foldConservatism, 0.4);
    assert.deepEqual(qwen.effective.priceRates, [1.2, 0.05, 3.6]);

    const other = resolveModelConfig(loaded.config, "gateway/gpt-5");
    assert.equal(other.effective.localCut, true);
    assert.equal(other.effective.foldConservatism, "auto");
    assert.equal(other.effective.priceRates, null);
    assert.deepEqual(other.matchedPatterns, []);
  });

  test("sessionOverrides 优先级最高，且支持 frozen", () => {
    const loaded = loadModelsConfig({
      "deepseek-v4.1-flash": {
        localCut: false,
        preset: "paper-v1",
        foldConservatism: "light",
      },
      "gateway/opencode-go/deepseek-v4.1-flash#high": {
        localCut: false,
        enabled: true,
      },
    });

    const result = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
      {
        enabled: false,
        frozen: true,
        preset: "experimental",
        localCut: true,
        ingressOffload: false,
        stageFold: false,
        // 非法会话覆盖应被忽略，不能写入生效配置
        debug: "not-a-bool",
        unknownKey: 123,
      },
    );
    assert.equal(result.effective.enabled, false);
    assert.equal(result.effective.frozen, true);
    assert.equal(result.effective.preset, "experimental");
    assert.equal(result.effective.localCut, true);
    assert.equal(result.effective.ingressOffload, false);
    assert.equal(result.effective.stageFold, false);
    assert.equal(result.effective.foldConservatism, "light"); // 未被会话覆盖
    assert.equal(result.effective.debug, false);
    assert.equal("unknownKey" in result.effective, false);

    // 不传 sessionOverrides 时模型覆盖生效
    const withoutOverride = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(withoutOverride.effective.enabled, true);
    assert.equal(withoutOverride.effective.localCut, false);
    assert.equal(withoutOverride.effective.preset, "paper-v1");
    assert.equal("frozen" in withoutOverride.effective, false);
  });

  test("ingressExcludedTools 在模型覆盖中：数组整体覆盖，{ append } 合并追加", () => {
    const dir = makeTempDir();
    const path = writeConfig(
      dir,
      "excluded.jsonc",
      JSON.stringify({
        ingressExcludedTools: ["base_tool"],
        models: {
          "deepseek-v4.1-flash": {
            ingressExcludedTools: ["replace_a", "replace_b"],
          },
          "gateway/opencode-go/deepseek-v4.1-flash": {
            ingressExcludedTools: { append: ["extra_tool"] },
          },
        },
      }),
    );
    const loaded = loadConfig({ configPath: path });
    assert.deepEqual(loaded.warnings, []);

    // 只命中 bareModelID：整体覆盖
    const replaced = resolveModelConfig(loaded.config, {
      providerID: "other",
      id: "acme/deepseek-v4.1-flash",
    });
    assert.deepEqual(replaced.effective.ingressExcludedTools, [
      "replace_a",
      "replace_b",
    ]);

    // bare 覆盖后再由 fullKey append 合并
    const appended = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash",
    );
    assert.deepEqual(appended.matchedPatterns, [
      "deepseek-v4.1-flash",
      "gateway/opencode-go/deepseek-v4.1-flash",
    ]);
    assert.deepEqual(appended.effective.ingressExcludedTools, [
      "replace_a",
      "replace_b",
      "extra_tool",
    ]);

    // 无模型覆盖时保留全局基线
    const baseline = resolveModelConfig(loaded.config, "gateway/gpt-5");
    assert.deepEqual(baseline.effective.ingressExcludedTools, ["base_tool"]);
  });

  test("effective.stateDir：null 时解析为 OpenCode 默认状态目录，显式配置优先", () => {
    const defaultConfig = cloneDefaults();
    const fromCtx = resolveModelConfig(
      defaultConfig,
      "gateway/qwen3-coder",
      {},
      { ctx: { paths: { state: "/tmp/ctx-state" } }, env: { XDG_STATE_HOME: "/tmp/xdg-state" } },
    );
    assert.equal(fromCtx.effective.stateDir, join("/tmp/ctx-state", "live-compact"));

    const fromXdg = resolveModelConfig(
      defaultConfig,
      "gateway/qwen3-coder",
      {},
      { XDG_STATE_HOME: "/tmp/xdg-state" },
    );
    assert.equal(
      fromXdg.effective.stateDir,
      join("/tmp/xdg-state", "opencode", "live-compact"),
    );

    const configured = resolveModelConfig(
      { ...cloneDefaults(), stateDir: "/tmp/explicit-state" },
      "gateway/qwen3-coder",
      {},
      { ctx: { paths: { state: "/tmp/ctx-state" } } },
    );
    assert.equal(configured.effective.stateDir, "/tmp/explicit-state");

    // 模型覆盖 stateDir 也生效
    const loaded = loadModelsConfig({
      "qwen3-coder": { stateDir: "/tmp/model-state" },
    });
    const perModel = resolveModelConfig(loaded.config, "gateway/qwen3-coder", {}, {
      XDG_STATE_HOME: "/tmp/xdg-state",
    });
    assert.equal(perModel.effective.stateDir, "/tmp/model-state");
  });

  test("直接传入部分配置或未清洗的 models 时防御性回落默认值", () => {
    const result = resolveModelConfig(
      {
        localCut: "bad",
        models: {
          "qwen3-coder": { debug: true, shadowMaxMb: -1 },
        },
      },
      "gateway/qwen3-coder",
    );
    assert.equal(result.effective.localCut, true);
    assert.equal(result.effective.debug, true);
    assert.equal(result.effective.shadowMaxMb, 512);
  });
});

describe("createConfigLoader 热重载", () => {
  test("每次 get() 检查 mtimeMs，变化时自动重新加载；文件删除后回落默认配置", () => {
    const dir = makeTempDir();
    const path = join(dir, "hot.jsonc");

    const loader = createConfigLoader({ configPath: path });
    assert.equal(loader.path, path);

    // 初始不存在：返回默认配置，不创建文件
    const first = loader.get();
    assert.equal(first.exists, false);
    assert.deepEqual(first.config, cloneDefaults());
    assert.equal(existsSync(path), false);

    // 创建文件后自动加载
    writeFileSync(path, '{ "enabled": false, "localCut": true }', "utf8");
    const second = loader.get();
    assert.equal(second.exists, true);
    assert.equal(second.config.enabled, false);
    assert.equal(second.config.localCut, true);
    // 未变化时返回同一缓存对象
    assert.equal(loader.get(), second);

    // 仅 mtime 变化（大小不变）也应重新加载
    writeFileSync(path, '{ "enabled": false, "localCut": false }', "utf8");
    const future = new Date(Date.now() + 5000);
    utimesSync(path, future, future);
    const third = loader.get();
    assert.notEqual(third, second);
    assert.equal(third.exists, true);
    assert.equal(third.config.localCut, false);
    assert.equal(third.mtimeMs > second.mtimeMs, true);

    // 加入按模型覆盖并再次更新
    writeFileSync(
      path,
      '{ "enabled": true, "models": { "qwen3-coder": { "localCut": false } } }',
      "utf8",
    );
    const later = new Date(Date.now() + 10000);
    utimesSync(path, later, later);
    const fourth = loader.get();
    assert.equal(fourth.config.enabled, true);
    assert.equal(
      resolveModelConfig(fourth.config, "gateway/qwen3-coder").effective.localCut,
      false,
    );

    // 文件删除后回落到默认配置
    unlinkSync(path);
    const fifth = loader.get();
    assert.equal(fifth.exists, false);
    assert.deepEqual(fifth.config, cloneDefaults());
  });

  test("热重载遇到解析错误时显式记录日志并返回默认配置", () => {
    const dir = makeTempDir();
    const path = writeConfig(dir, "hot-broken.jsonc", '{ "enabled": false }');
    const errors = [];
    const logger = {
      error: (...args) => errors.push(args),
    };
    const loader = createConfigLoader({ configPath: path, logger });
    const good = loader.get();
    assert.equal(good.config.enabled, false);
    assert.equal(errors.length, 0);

    writeFileSync(path, '{ "enabled": }', "utf8");
    const later = new Date(Date.now() + 5000);
    utimesSync(path, later, later);
    const broken = loader.get();
    assert.equal(errors.length, 1);
    assert.ok(broken.error instanceof Error);
    assert.deepEqual(broken.config, cloneDefaults());
  });
});

describe("config.example.jsonc", () => {
  const examplePath = fileURLToPath(
    new URL("../config.example.jsonc", import.meta.url),
  );

  test("示例文件可被解析且校验零告警，演示全部关键场景", () => {
    const loaded = loadConfig({ configPath: examplePath });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.error, undefined);
    assert.deepEqual(loaded.warnings, []);

    // 示例中显式写出的全局值应与默认值一致
    assert.deepEqual(loaded.config, {
      ...cloneDefaults(),
      models: loaded.config.models,
    });
    assert.ok(Object.keys(loaded.config.models).length >= 4);

    // 强推理模型关闭 L2，覆盖 foldConservatism 与 priceRates
    const ds = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash#high",
    );
    assert.equal(ds.effective.localCut, false);
    assert.equal(ds.effective.foldConservatism, "light");
    assert.deepEqual(ds.effective.priceRates, [0.15, 0.003, 0.6]);
    assert.equal(ds.effective.activeWorkHysteresis, 3);
    assert.equal(ds.effective.reserveTokens, 120000);
    assert.equal(ds.effective.ingressMinTokens, 2000);
    assert.deepEqual(ds.effective.ingressExcludedTools, [
      "web_fetch",
      "my_custom_tool",
    ]);

    // 路由通配：某个 provider 整体停用
    const disabled = resolveModelConfig(loaded.config, "some-provider/model-x");
    assert.equal(disabled.effective.enabled, false);
    assert.deepEqual(disabled.matchedPatterns, ["*", "some-provider/*"]);
  });
});

describe("审计回归：ingressExcludedTools 展平与配置加载缓存", () => {
  test("顶层 ingressExcludedTools { append } 展平为数组，并与模型级/会话级 append 叠加", () => {
    const dir = makeTempDir();
    const path = writeConfig(
      dir,
      "excluded-append.jsonc",
      JSON.stringify({
        ingressExcludedTools: { append: ["foo"] },
        models: {
          "deepseek-v4.1-flash": {
            ingressExcludedTools: { append: ["bar"] },
          },
        },
      }),
    );
    const loaded = loadConfig({ configPath: path });
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.config.ingressExcludedTools, ["foo"]);

    const modelOnly = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash",
    );
    assert.deepEqual(modelOnly.effective.ingressExcludedTools, ["foo", "bar"]);

    const sessionOnly = resolveModelConfig(loaded.config, "gateway/other", {
      ingressExcludedTools: { append: ["bar"] },
    });
    assert.deepEqual(sessionOnly.effective.ingressExcludedTools, ["foo", "bar"]);

    const both = resolveModelConfig(
      loaded.config,
      "gateway/opencode-go/deepseek-v4.1-flash",
      { ingressExcludedTools: { append: ["baz"] } },
    );
    assert.deepEqual(both.effective.ingressExcludedTools, ["foo", "bar", "baz"]);
  });

  test("mergeRawConfigs 多层合并中高层 { append } 与低层数组正确追加（含模型内字段）", () => {
    const merged = mergeRawConfigs(
      {
        ingressExcludedTools: ["foo"],
        models: { m: { ingressExcludedTools: ["foo"] } },
      },
      {
        ingressExcludedTools: { append: ["bar"] },
        models: { m: { ingressExcludedTools: { append: ["bar"] } } },
      },
    );
    assert.deepEqual(merged.ingressExcludedTools, ["foo", "bar"]);
    assert.deepEqual(merged.models.m.ingressExcludedTools, ["foo", "bar"]);
  });

  test("createConfigLoader 对非法 JSONC 按文件签名缓存异常（不重复告警），修复后恢复正常加载", () => {
    const dir = makeTempDir();
    const path = writeConfig(dir, "hot-syntax-cached.jsonc", '{ "enabled": false }');
    const errors = [];
    const logger = { error: (...args) => errors.push(args) };
    const loader = createConfigLoader({ configPath: path, logger });

    const good = loader.get();
    assert.equal(good.config.enabled, false);
    assert.equal(errors.length, 0);

    writeFileSync(path, '{ "enabled": }', "utf8");
    const future = new Date(Date.now() + 5000);
    utimesSync(path, future, future);
    const broken = loader.get();
    assert.equal(errors.length, 1);
    assert.ok(broken.error instanceof Error);

    for (let index = 0; index < 3; index += 1) {
      assert.equal(loader.get(), broken);
    }
    assert.equal(errors.length, 1, "同一损坏文件签名不应重复读取与告警");

    writeFileSync(path, '{ "enabled": true, "localCut": false }', "utf8");
    const later = new Date(Date.now() + 10000);
    utimesSync(path, later, later);
    const fixed = loader.get();
    assert.equal(fixed.error, undefined);
    assert.equal(fixed.config.enabled, true);
    assert.equal(fixed.config.localCut, false);
    assert.equal(errors.length, 1);
  });
});
