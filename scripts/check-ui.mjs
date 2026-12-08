import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const baselinePath = new URL("../ui-baseline.json", import.meta.url);
const srcRoot = resolve(root, "apps/web/src");

const HARD_COLOR_RE = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
const PALETTE_CLASS_RE =
  /(?:^|[\s"'`])(?:hover:|focus:|focus-visible:|dark:)*(?:bg|text|border|ring)-(?:amber|red|blue|green|emerald|yellow|orange|gray|slate|zinc|neutral|stone|white|black)(?:-\d+)?(?:\/\d+)?(?=$|[\s"'`])/;
const RADIUS_RE = /\brounded-(?:xl|lg|md|sm|xs|t-xl|t-lg|t-md|t-sm|b-xl|b-lg|b-md|b-sm)\b|\brounded(?![-[/\w])/;
const MODAL_WIDTH_RE = /(?:sm:|md:|lg:)?max-w-/;
const ALLOWED_INPUT_TYPES = new Set(["file", "radio", "checkbox", "color", "hidden", "range"]);
const ICON_BUTTON_SIZES = new Set(["icon", "icon-sm", "icon-xs"]);
const CONTROL_COMPONENTS_NO_TITLE = new Set(["Button", "IconButton", "BackButton", "RowButton", "Badge"]);

function isAllowedInputTypeExpr(initializer) {
  const direct = getStringLiteralValue(initializer);
  if (direct !== null) return ALLOWED_INPUT_TYPES.has(direct.toLowerCase());
  if (
    initializer &&
    ts.isJsxExpression(initializer) &&
    initializer.expression &&
    ts.isConditionalExpression(initializer.expression)
  ) {
    const whenTrue = getStringLiteralValue(initializer.expression.whenTrue);
    const whenFalse = getStringLiteralValue(initializer.expression.whenFalse);
    return (
      whenTrue !== null &&
      whenFalse !== null &&
      ALLOWED_INPUT_TYPES.has(whenTrue.toLowerCase()) &&
      ALLOWED_INPUT_TYPES.has(whenFalse.toLowerCase())
    );
  }
  return false;
}

function isPrimitive(relPath) {
  return relPath.startsWith("apps/web/src/components/primitives/");
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "test") continue;
      collectFiles(full, out);
    } else if (
      (full.endsWith(".ts") || full.endsWith(".tsx")) &&
      !full.endsWith(".test.ts") &&
      !full.endsWith(".test.tsx")
    ) {
      out.push(full);
    }
  }
  return out;
}

function getStringLiteralValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isJsxExpression(node) && node.expression) {
    if (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression)) {
      return node.expression.text;
    }
  }
  return null;
}

function collectClassStrings(node, results) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    results.push({ node, text: node.text });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    results.push({ node: node.head, text: node.head.text });
    for (const span of node.templateSpans) {
      collectClassStrings(span.expression, results);
      results.push({ node: span.literal, text: span.literal.text });
    }
    return;
  }
  ts.forEachChild(node, (child) => collectClassStrings(child, results));
}

function getAttr(attributes, name) {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.text === name) return prop;
  }
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function endLineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

/** Scan one TypeScript/JSX file for UI architecture and design-token violations. */
export function scanSource(relPath, content) {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, kind);
  const findings = [];
  const primitive = isPrimitive(relPath);
  const isIconButton = relPath === "apps/web/src/components/IconButton.tsx";
  const isModal = relPath === "apps/web/src/components/Modal.tsx";

  const push = (rule, message, node) => {
    findings.push({
      rule,
      message,
      path: relPath,
      startLine: lineOf(sf, node),
      endLine: endLineOf(sf, node),
    });
  };

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      const isDomTag = /^[a-z]/.test(tag);

      // 1. No title= on non-iframe controls / DOM elements
      if (isDomTag ? tag !== "iframe" : CONTROL_COMPONENTS_NO_TITLE.has(tag)) {
        const titleAttr = getAttr(node.attributes, "title");
        if (titleAttr) {
          push("ui/no-title-attribute", `Avoid title= on <${tag}>; use Tip for controls.`, titleAttr);
        }
      }

      // 2. No raw icon-only <Button size="icon*"> outside primitives, IconButton, and Modal
      if (!primitive && !isIconButton && !isModal && tag === "Button") {
        const sizeVal = getStringLiteralValue(getAttr(node.attributes, "size")?.initializer);
        if (sizeVal && ICON_BUTTON_SIZES.has(sizeVal)) {
          push("ui/icon-button-wrapper", `Use IconButton instead of <Button size="${sizeVal}">.`, node);
        }
      }

      // 3. No <Icon size=...> inside primitives
      if (primitive && tag === "Icon") {
        const sizeAttr = getAttr(node.attributes, "size");
        if (sizeAttr) {
          push("ui/primitive-icon-size", "Icons inside primitives must use primitive CSS sizing, not size=.", sizeAttr);
        }
      }

      // 4. No raw form controls (<select>, <textarea>, or typed <input>) outside primitives
      if (!primitive && (tag === "select" || tag === "textarea")) {
        push("ui/raw-control", `Use primitive component instead of raw <${tag}>.`, node);
      }
      if (!primitive && tag === "input") {
        const typeAttr = getAttr(node.attributes, "type")?.initializer;
        if (!isAllowedInputTypeExpr(typeAttr)) {
          const typeVal = getStringLiteralValue(typeAttr)?.toLowerCase() ?? "text";
          push("ui/raw-control", `Use Input primitive instead of raw <input type="${typeVal}">.`, node);
        }
      }

      // 5. No DialogContent / AlertDialogContent outside primitives and Modal.tsx
      if (!primitive && !isModal && (tag === "DialogContent" || tag === "AlertDialogContent")) {
        push("ui/direct-dialog", `Use Modal or CompactModal instead of <${tag}> directly.`, node);
      }

      // 6. No width overrides passed onto Modal / CompactModal
      if (tag === "Modal" || tag === "CompactModal") {
        const clsAttr = getAttr(node.attributes, "className");
        if (clsAttr?.initializer) {
          const strs = [];
          collectClassStrings(clsAttr.initializer, strs);
          for (const { node: strNode, text } of strs) {
            if (MODAL_WIDTH_RE.test(text)) {
              push("ui/modal-width", `Do not pass max-w-* width classes to <${tag}>.`, strNode);
            }
          }
        }
      }

      // 7. Hardcoded colors & non-standard corner radii inside className attributes
      if (!primitive) {
        const clsAttr = getAttr(node.attributes, "className");
        if (clsAttr?.initializer) {
          const strs = [];
          collectClassStrings(clsAttr.initializer, strs);
          for (const { node: strNode, text } of strs) {
            if (HARD_COLOR_RE.test(text) || PALETTE_CLASS_RE.test(text)) {
              push(
                "ui/hardcoded-color",
                "Use Engawa theme tokens instead of hard-coded or raw palette colors.",
                strNode,
              );
            }
            if (RADIUS_RE.test(text)) {
              push("ui/allowed-radius", "Use allowed corner radii (rounded-2xl, rounded-3xl, rounded-full).", strNode);
            }
          }
        }
        const styleAttr = getAttr(node.attributes, "style");
        if (styleAttr?.initializer && tag !== "svg" && !relPath.endsWith("BotAvatar.tsx")) {
          const strs = [];
          collectClassStrings(styleAttr.initializer, strs);
          for (const { node: strNode, text } of strs) {
            if (HARD_COLOR_RE.test(text)) {
              push("ui/hardcoded-color", "Use CSS theme variables instead of hex colors in inline styles.", strNode);
            }
          }
        }
      }
    }

    // Catch palette / radius tokens stored in top-level style constants (e.g., const ROW = "... rounded-2xl ...")
    if (!primitive && ts.isVariableDeclaration(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      const text = node.initializer.text;
      if (PALETTE_CLASS_RE.test(text)) {
        push("ui/hardcoded-color", "Use Engawa theme tokens instead of raw palette colors.", node.initializer);
      }
      if (RADIUS_RE.test(text)) {
        push(
          "ui/allowed-radius",
          "Use allowed corner radii (rounded-2xl, rounded-3xl, rounded-full).",
          node.initializer,
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return findings;
}

/** Match exact source findings, allowing line shifts but never extra occurrences. */
export function fingerprint(finding, readSource) {
  const source = readSource(finding.path).split(/\r?\n/);
  const context = source.slice(Math.max(0, finding.startLine - 2), finding.endLine + 1).join("\n");
  const hash = createHash("sha256")
    .update(`${finding.rule}\n${finding.message}\n${context}`)
    .digest("hex")
    .slice(0, 24);
  return `${finding.path}:${finding.rule}:${hash}`;
}

export function compareFindings(findings, baseline, readSource) {
  const remaining = { ...baseline };
  const current = {};
  const added = [];
  for (const finding of findings) {
    const key = fingerprint(finding, readSource);
    current[key] = (current[key] ?? 0) + 1;
    if ((remaining[key] ?? 0) > 0) remaining[key]--;
    else added.push(finding);
  }
  return { added, current };
}

function main(args) {
  const prune = args.includes("--prune");
  const files = collectFiles(srcRoot);
  const sources = new Map();
  const readSource = (relPath) => {
    if (!sources.has(relPath)) sources.set(relPath, readFileSync(resolve(root, relPath), "utf8"));
    return sources.get(relPath);
  };

  const allFindings = [];
  for (const fullPath of files) {
    const relPath = relative(root, fullPath).split(sep).join("/");
    allFindings.push(...scanSource(relPath, readSource(relPath)));
  }

  let existing = {};
  try {
    existing = JSON.parse(readFileSync(baselinePath, "utf8")).findings ?? {};
  } catch {
    existing = {};
  }

  const { added, current } = compareFindings(allFindings, existing, readSource);
  if (prune) {
    const next = {
      description: "Adopted pre-existing UI guardrail exceptions. Run `npm run check:ui:prune` only to shrink.",
      findings: current,
    };
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`check:ui pruned; ${Object.values(current).reduce((a, b) => a + b, 0)} exception(s) recorded.`);
    return;
  }

  for (const f of added) {
    console.error(`${f.path}:${f.startLine} ${f.rule}: ${f.message}`);
  }
  if (added.length > 0) {
    console.error(`${added.length} new UI guardrail finding(s). Fix them rather than expanding ui-baseline.json.`);
    process.exitCode = 1;
    return;
  }

  const accepted = Object.values(current).reduce((a, b) => a + b, 0);
  console.log(`check:ui passed; ${accepted} existing exception(s) matched ui-baseline.json.`);
}

const invokedPath = process.argv[1] && resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
