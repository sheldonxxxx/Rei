// The release workflow uploads each image's digest list per architecture and downloads the two for one image when
// merging its multi-arch manifest. The pattern must not also match another image whose name shares a prefix, such as
// `exec` and `exec-shim`.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"));
const build = workflow.jobs["images-build"];
const merge = workflow.jobs["images-merge"];
const images = build.strategy.matrix.image;
const targets = build.strategy.matrix.target;

const uploadStep = build.steps.find(
  (step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name?.startsWith("digests-"),
);
const downloadStep = merge.steps.find(
  (step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.pattern?.startsWith("digests-"),
);

const render = (template, matrix) =>
  template.replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => String(matrix[key]));
const globToRegExp = (pattern) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );

describe("release workflow image digest artifacts", () => {
  it("uploads and downloads digest artifacts", () => {
    expect(uploadStep?.with?.name, "missing digest upload step").toBeDefined();
    expect(downloadStep?.with?.pattern, "missing digest download pattern").toBeDefined();
  });

  const artifacts = images.flatMap((image) =>
    targets.map((target) => ({ image, target, name: render(uploadStep.with.name, { image, target }) })),
  );

  it("gives every image and target a distinct artifact name", () => {
    expect(new Set(artifacts.map((artifact) => artifact.name)).size).toBe(artifacts.length);
  });

  for (const image of images) {
    it(`downloads exactly the two arch digests of ${image}`, () => {
      const pattern = render(downloadStep.with.pattern, { image });
      const matched = artifacts.filter((artifact) => globToRegExp(pattern).test(artifact.name));
      expect(matched.map((artifact) => artifact.image)).toEqual([image, image]);
      expect(matched.map((artifact) => artifact.target).sort()).toEqual([...targets].sort());
    });
  }
});
