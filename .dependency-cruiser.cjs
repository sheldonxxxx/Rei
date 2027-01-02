const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

/** Every app written in TypeScript: none may reach into another. */
const apps = readdirSync(join(__dirname, "apps")).filter((app) =>
  existsSync(join(__dirname, "apps", app, "package.json")),
);

/** Runtime boundaries are enforced independently of TypeScript's type safety. */
module.exports = {
  forbidden: [
    {
      name: "history-indexing-hides-its-implementation",
      severity: "error",
      from: {
        path: "^apps/server/src/",
        pathNot: "^apps/server/src/(memory/(history-indexing|index|worker)[.]ts$|retrieval/)",
      },
      to: { path: "^apps/server/src/(memory/(index|worker)|retrieval/(outbox|syncer))[.]ts$" },
    },
    {
      name: "no-unresolved-imports",
      severity: "error",
      from: {},
      to: { couldNotResolve: true, pathNot: "^vite/client$" },
    },
    {
      name: "logging-is-independent",
      severity: "error",
      from: { path: "^packages/logging/src/" },
      to: { path: "^(apps|packages/protocol)/" },
    },
    {
      name: "protocol-is-independent",
      severity: "error",
      from: { path: "^packages/protocol/src/" },
      to: { path: "^apps/" },
    },
    {
      name: "packages-do-not-import-apps",
      severity: "error",
      from: { path: "^packages/[^/]+/src/" },
      to: { path: "^apps/" },
    },
    ...apps.map((app) => ({
      name: `${app}-workspace-boundary`,
      severity: "error",
      from: { path: `^apps/${app}/src/` },
      to: {
        path: "^apps/",
        pathNot: `^apps/${app}/`,
      },
    })),
    {
      name: "gateway-core-does-not-import-node-adapters",
      severity: "error",
      from: { path: "^apps/gateway/src/core/" },
      to: { path: "^apps/gateway/src/node/" },
    },
    {
      name: "server-domain-does-not-import-node-adapters",
      severity: "error",
      from: { path: "^apps/server/src/", pathNot: "^apps/server/src/(node/|main[.]ts$)" },
      to: { path: "^apps/server/src/node/" },
    },
    // The bottom layers of the server (docs/code-quality.md#architecture-and-dependency-checks). util/ and db/ import
    // nothing above them, and store/ may use only the domain files it uses today, so the import cycle across the
    // server's folders cannot grow through its foundations.
    {
      name: "server-util-is-a-leaf",
      severity: "error",
      from: { path: "^apps/server/src/util/" },
      to: { path: "^apps/server/src/", pathNot: "^apps/server/src/util/" },
    },
    {
      name: "server-db-depends-only-on-util",
      severity: "error",
      from: { path: "^apps/server/src/db/" },
      to: { path: "^apps/server/src/", pathNot: "^apps/server/src/(db|util)/" },
    },
    {
      name: "server-store-does-not-reach-further-into-domain",
      severity: "error",
      from: { path: "^apps/server/src/store/" },
      to: {
        path: "^apps/server/src/",
        pathNot: [
          "^apps/server/src/(store|db|util)/",
          // Known edges from store/ into domain code: move these down or out, and remove each one here when it goes.
          "^apps/server/src/(conversation/(branches|ledger|runs|view-model)|devices/exec-backend|memory/(history-indexing|rows|text)|notify/preview|policy/decision|surfaces/text)[.]ts$",
        ],
      },
    },
    {
      name: "production-does-not-import-tests",
      severity: "error",
      from: { path: "^(apps/[^/]+|packages/[^/]+)/src/", pathNot: "[.]test[.]tsx?$|/test/" },
      to: { path: "[.]test[.]tsx?$|/(test|tests|eval)/" },
    },
    {
      name: "web-does-not-import-node",
      severity: "error",
      from: { path: "^apps/web/src/" },
      to: { dependencyTypes: ["core"] },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "apps/web/tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "node", "default"],
      extensions: [".ts", ".tsx", ".js", ".json"],
    },
  },
};
