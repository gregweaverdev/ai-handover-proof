import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { CheckResult, Finding } from "../types.js";

export interface StaticRuleInfo {
  id: string;
  rule: string;
  title: string;
  controlArea: string;
  mappings: string[];
}

export const STATIC_RULES: StaticRuleInfo[] = [
  {
    id: "S1",
    rule: "BROWSER_EXPOSED_AI_KEY",
    title: "Paid AI or payment secret exposed to the browser",
    controlArea: "Spend Guards",
    mappings: [
      "OWASP Top 10 for LLM Applications 2026, LLM06 Unbounded Consumption",
      "OWASP Top 10 for LLM Applications 2026, LLM02 Sensitive Information Disclosure",
    ],
  },
  {
    id: "S2",
    rule: "UNBOUNDED_AI_OUTPUT",
    title: "Model call without an explicit output limit",
    controlArea: "Spend Guards",
    mappings: ["OWASP Top 10 for LLM Applications 2026, LLM06 Unbounded Consumption"],
  },
  {
    id: "S3",
    rule: "UNPROTECTED_PAID_AI_ROUTE",
    title: "Paid model route without a sign-in or rate-limit guard",
    controlArea: "Spend Guards",
    mappings: [
      "OWASP Top 10 for LLM Applications 2026, LLM06 Unbounded Consumption",
      "OWASP Top 10 for Agentic Applications 2026, ASI02 Tool Misuse and Exploitation",
    ],
  },
];

const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "out", "coverage", "build", ".turbo", ".vercel"]);

const AI_PROVIDERS = "OPENAI|ANTHROPIC|CLAUDE|XAI|GEMINI|GOOGLE_GENAI|GOOGLE_GENERATIVE|MISTRAL|COHERE|GROQ|OPENROUTER|REPLICATE|TOGETHER|PERPLEXITY|DEEPSEEK";
const CREDENTIAL_WORD = "(?:KEY|SECRET|TOKEN|PRIVATE)";
const PUBLIC_AI_KEY = new RegExp(`^NEXT_PUBLIC_(?:[A-Z0-9]+_)*?(?:${AI_PROVIDERS})(?:_[A-Z0-9]+)*_${CREDENTIAL_WORD}(?:_[A-Z0-9]+)*$`);
const PUBLIC_STRIPE_SECRET = /^NEXT_PUBLIC_STRIPE_(?:SECRET|SK|RESTRICTED)[A-Z0-9_]*$/;
const SECRET_LITERAL = /^(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{8,}|xai-[A-Za-z0-9]{8,})$/;

const MODEL_CALLS = new Set(["generateText", "streamText", "generateObject", "streamObject"]);
const MODEL_METHODS = new Set([
  "chat.completions.create",
  "completions.create",
  "messages.create",
  "messages.stream",
  "responses.create",
  "responses.stream",
  "models.generateContent",
  "models.generateContentStream",
]);
const OUTPUT_LIMITS = new Set(["maxTokens", "maxOutputTokens", "max_tokens", "maxCompletionTokens", "max_completion_tokens", "max_output_tokens"]);
const STEP_LIMITS = new Set(["maxSteps", "stopWhen", "maxTurns", "max_steps"]);

const GUARD_WORDS = /(?:^|[^a-z])(?:auth|session|currentuser|getuser|requireuser|requireauth|verifytoken|verifyjwt|jwt|clerk|getserversession|gettoken|ratelimit|rate_limit|ratelimiter|limiter|throttle|upstash|arcjet|checklimit)(?:[^a-z]|$)/i;

interface IgnoreRule {
  pattern: string;
  rule?: string;
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if ("\\.+?^${}()|[]".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  const anchored = glob.includes("/") ? "^" : "(?:^|/)";
  return new RegExp(anchored + re + (glob.endsWith("/") ? ".*" : "$"));
}

export function loadIgnore(root: string, ignoreFile = ".handoverignore"): IgnoreRule[] {
  const file = path.isAbsolute(ignoreFile) ? ignoreFile : path.join(root, ignoreFile);
  if (!fs.existsSync(file)) return [];
  const rules: IgnoreRule[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(S[123])\s*:\s*(.+)$/);
    if (m) rules.push({ rule: m[1], pattern: m[2].trim() });
    else rules.push({ pattern: line });
  }
  return rules;
}

function ignored(rules: IgnoreRule[], rel: string, ruleId: string): boolean {
  const normal = rel.split(path.sep).join("/");
  return rules.some((r) => (!r.rule || r.rule === ruleId) && (globToRegExp(r.pattern).test(normal) || globToRegExp(r.pattern.replace(/\/$/, "/**")).test(normal)));
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isClientComponent(sf: ts.SourceFile): boolean {
  for (const st of sf.statements) {
    if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) {
      if (st.expression.text === "use client") return true;
      continue;
    }
    break;
  }
  return false;
}

function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return `${calleeName(expr.expression)}.${expr.name.text}`;
  return "";
}

function isModelCall(call: ts.CallExpression): boolean {
  const name = calleeName(call.expression);
  if (!name) return false;
  const last = name.split(".").pop()!;
  if (MODEL_CALLS.has(last) && !name.includes(".")) return true;
  if (MODEL_CALLS.has(last) && /^(?:ai|sdk)\./.test(name)) return true;
  for (const m of MODEL_METHODS) if (name === m || name.endsWith("." + m)) return true;
  if (/\.generateContent(?:Stream)?$/.test(name)) return true;
  return false;
}

function propName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (!p.name) return undefined;
  if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) return p.name.text;
  return undefined;
}

function hasSpread(obj: ts.ObjectLiteralExpression): boolean {
  return obj.properties.some((p) => ts.isSpreadAssignment(p));
}

function isRouteFile(rel: string): boolean {
  const n = rel.split(path.sep).join("/");
  return /(?:^|\/)(?:src\/)?app\/(?:.*\/)?route\.(?:ts|tsx|js|jsx|mjs)$/.test(n) || /(?:^|\/)(?:src\/)?pages\/api\/.+\.(?:ts|tsx|js|jsx|mjs)$/.test(n);
}

function isMiddlewareFile(rel: string): boolean {
  const n = rel.split(path.sep).join("/");
  return /^(?:src\/)?(?:middleware|proxy)\.(?:ts|js|mjs)$/.test(n);
}

function envNameFromAccess(node: ts.Node): string | undefined {
  // process.env.NAME
  if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const env = node.expression;
    if (ts.isIdentifier(env.expression) && env.expression.text === "process" && env.name.text === "env") return node.name.text;
  }
  // process.env["NAME"]
  if (ts.isElementAccessExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const env = node.expression;
    if (ts.isIdentifier(env.expression) && env.expression.text === "process" && env.name.text === "env" && ts.isStringLiteral(node.argumentExpression)) {
      return node.argumentExpression.text;
    }
  }
  return undefined;
}

function isPublicSecretName(name: string): boolean {
  if (!name.startsWith("NEXT_PUBLIC_")) return false;
  if (/PUBLISHABLE/.test(name)) return false;
  return PUBLIC_AI_KEY.test(name) || PUBLIC_STRIPE_SECRET.test(name);
}

interface FileScan {
  rel: string;
  sf: ts.SourceFile;
  findings: Finding[];
  modelCalls: ts.CallExpression[];
  guardSeen: boolean;
}

function isSdkApiKeyLiteral(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent || !ts.isPropertyAssignment(parent) || parent.initializer !== node) return false;
  if (propName(parent) !== "apiKey") return false;
  const obj = parent.parent;
  if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
  const created = obj.parent;
  if (!created || !ts.isNewExpression(created)) return false;
  const ctor = calleeName(created.expression);
  return /(?:^|\.)(?:OpenAI|Anthropic|XAI|GoogleGenAI|GoogleGenerativeAI|Mistral|CohereClient|Groq)$/.test(ctor);
}

function scanSource(rel: string, text: string): FileScan {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const findings: Finding[] = [];
  const modelCalls: ts.CallExpression[] = [];
  const client = isClientComponent(sf);
  let guardSeen = false;
  const lines = text.split(/\r?\n/);

  const inlineIgnored = (line: number, ruleId: string): boolean => {
    const here = lines[line - 1] ?? "";
    const prev = lines[line - 2] ?? "";
    const re = new RegExp(`handover-ignore(?:\\s+(\\S+))?`);
    for (const l of [here, prev]) {
      const m = l.match(re);
      if (m && (!m[1] || m[1].split(",").includes(ruleId))) return true;
    }
    return false;
  };

  const add = (ruleId: string, node: ts.Node, message: string) => {
    const line = lineOf(sf, node);
    if (inlineIgnored(line, ruleId)) return;
    findings.push({ rule: ruleId, file: rel, line, message });
  };

  const visit = (node: ts.Node) => {
    const envName = envNameFromAccess(node);
    if (envName && isPublicSecretName(envName)) {
      add("S1", node, `process.env.${envName} is readable by browser code because of the NEXT_PUBLIC_ prefix`);
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isPublicSecretName(node.text)) {
      add("S1", node, `"${node.text}" names a secret that Next.js would expose to the browser`);
    }

    if (
      client &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      SECRET_LITERAL.test(node.text) &&
      !isSdkApiKeyLiteral(node)
    ) {
      add("S1", node, "A secret key is written into a client component, so the browser bundle carries it");
    }

    if (client && ts.isNewExpression(node)) {
      const ctor = calleeName(node.expression);
      const sdk = /(?:^|\.)(?:OpenAI|Anthropic|XAI|GoogleGenAI|GoogleGenerativeAI|Mistral|CohereClient|Groq)$/.test(ctor);
      if (sdk) {
        const arg = node.arguments?.[0];
        let detail = "without passing a key, so it falls back to an environment variable";
        if (arg && ts.isObjectLiteralExpression(arg)) {
          for (const p of arg.properties) {
            if (propName(p) === "apiKey" && ts.isPropertyAssignment(p)) {
              const init = p.initializer;
              if (
                (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) &&
                SECRET_LITERAL.test(init.text)
              ) {
                detail = "with a secret key written into the source";
              } else {
                const env = envNameFromAccess(init);
                if (env?.startsWith("NEXT_PUBLIC_")) {
                  detail = `using ${env}, which Next.js exposes to the browser`;
                } else if (env) {
                  detail = `using the server variable ${env}`;
                } else {
                  detail = "with a key supplied in the browser";
                }
              }
            }
          }
        }
        add("S1", node, `Client component creates ${ctor} ${detail}; model calls from the browser expose the key or let anyone spend it`);
      }
    }

    if (ts.isCallExpression(node) && isModelCall(node)) {
      modelCalls.push(node);
      const arg = node.arguments[0];
      const name = calleeName(node.expression);
      if (arg && ts.isObjectLiteralExpression(arg) && !hasSpread(arg)) {
        const names = new Set(arg.properties.map(propName).filter((x): x is string => Boolean(x)));
        let nestedSpread = false;
        for (const prop of arg.properties) {
          const nestedName = propName(prop);
          if (
            (nestedName === "config" || nestedName === "generationConfig") &&
            ts.isPropertyAssignment(prop) &&
            ts.isObjectLiteralExpression(prop.initializer)
          ) {
            if (hasSpread(prop.initializer)) nestedSpread = true;
            for (const inner of prop.initializer.properties) {
              const innerName = propName(inner);
              if (innerName) names.add(innerName);
            }
          }
        }
        const limited = [...OUTPUT_LIMITS].some((k) => names.has(k));
        if (!limited && !nestedSpread) {
          add("S2", node, `${name}() sets no output limit (maxOutputTokens, maxTokens or max_tokens)`);
        }
        if (names.has("tools")) {
          const stepped = [...STEP_LIMITS].some((k) => names.has(k));
          if (!stepped) {
            add("S2", node, `${name}() passes tools but sets no step limit (stopWhen or maxSteps)`);
          }
        }
      } else if (!arg) {
        add("S2", node, `${name}() is called without options, so no output limit is set`);
      }
    }

    if (ts.isIdentifier(node) && GUARD_WORDS.test(node.text)) guardSeen = true;
    if (ts.isStringLiteral(node) && /next-auth|@clerk|lucia|better-auth|@upstash\/ratelimit|rate-limiter|arcjet/.test(node.text)) guardSeen = true;

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { rel, sf, findings, modelCalls, guardSeen };
}

function scanEnvFile(rel: string, text: string): Finding[] {
  const findings: Finding[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) return;
    if (isPublicSecretName(m[1])) {
      findings.push({ rule: "S1", file: rel, line: i + 1, message: `${m[1]} is readable by browser code because of the NEXT_PUBLIC_ prefix` });
    }
    const value = m[2].trim().replace(/^['"]|['"]$/g, "");
    if (m[1].startsWith("NEXT_PUBLIC_") && SECRET_LITERAL.test(value)) {
      findings.push({
        rule: "S1",
        file: rel,
        line: i + 1,
        message: `${m[1]} holds a secret key written into an environment file`,
      });
    }
  });
  return findings;
}

export interface StaticScanResult {
  root: string;
  filesScanned: number;
  results: CheckResult[];
  ignoredCount: number;
}

export function scanBillRisk(root: string, ignoreFile = ".handoverignore"): StaticScanResult {
  const abs = path.resolve(root);
  if (!fs.existsSync(abs)) {
    throw new Error(`Scan folder does not exist: ${abs}`);
  }
  if (!fs.statSync(abs).isDirectory()) {
    throw new Error(`Scan path is not a folder: ${abs}`);
  }
  const ignore = loadIgnore(abs, ignoreFile);
  const files = listFiles(abs);
  const scans: FileScan[] = [];
  const envFindings: Finding[] = [];
  let scanned = 0;

  for (const file of files) {
    const rel = path.relative(abs, file);
    const base = path.basename(file);
    if (/^\.env(?:\..+)?$/.test(base) && !/\.example$|\.sample$/.test(base)) {
      scanned++;
      envFindings.push(...scanEnvFile(rel, fs.readFileSync(file, "utf8")));
      continue;
    }
    if (!SOURCE_EXT.has(path.extname(file)) || file.endsWith(".d.ts")) continue;
    scanned++;
    scans.push(scanSource(rel, fs.readFileSync(file, "utf8")));
  }

  const middlewareGuardsApi = scans.some((s) => {
    if (!isMiddlewareFile(s.rel) || !s.guardSeen) return false;
    const text = s.sf.getFullText();
    const matcher = text.match(/matcher\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/);
    if (!matcher) return true;
    return /api|\(\?|\.\*/.test(matcher[1]) || !/^(?:\[)?["']\/(?!api)/.test(matcher[1].trim());
  });

  const all: Finding[] = [...envFindings];
  for (const s of scans) {
    all.push(...s.findings);
    if (isRouteFile(s.rel) && s.modelCalls.length > 0 && !s.guardSeen && !middlewareGuardsApi) {
      const first = s.modelCalls[0];
      const line = lineOf(s.sf, first);
      const lines = s.sf.getFullText().split(/\r?\n/);
      const inline = (n: number): boolean => {
        const here = lines[n - 1] ?? "";
        const prev = lines[n - 2] ?? "";
        const re = /handover-ignore(?:\s+(\S+))?/;
        for (const l of [here, prev]) {
          const m = l.match(re);
          if (m && (!m[1] || m[1].split(",").includes("S3"))) return true;
        }
        return false;
      };
      if (!inline(line)) {
        all.push({
          rule: "S3",
          file: s.rel,
          line,
          message: `Route calls ${calleeName(first.expression)}() and no sign-in, session or rate-limit check was found in the route or in middleware`,
        });
      }
    }
  }

  let ignoredCount = 0;
  const kept = all.filter((f) => {
    if (ignored(ignore, f.file, f.rule)) {
      ignoredCount++;
      return false;
    }
    return true;
  });

  const results = STATIC_RULES.map((rule) => {
    const findings = kept.filter((f) => f.rule === rule.id).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return {
      id: rule.id,
      title: rule.title,
      kind: "static" as const,
      status: findings.length === 0 ? ("pass" as const) : ("fail" as const),
      summary:
        findings.length === 0
          ? "No matching pattern was found in the scanned source."
          : `${findings.length} ${findings.length === 1 ? "finding" : "findings"} in the scanned source.`,
      controlArea: rule.controlArea,
      mappings: rule.mappings,
      findings,
    };
  });

  return { root: abs, filesScanned: scanned, results, ignoredCount };
}
