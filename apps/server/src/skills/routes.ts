import {
  deleteSkillRoute,
  exportSkillRoute,
  importSkillRoute,
  type SkillSummary,
  skillRoute,
  skillsRoute,
  updateSkillRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { badRequest, HttpError, notFound } from "../util/errors.ts";
import type { SkillStore } from "./store.ts";
import { exportZip, importZip } from "./zip.ts";

const param = (c: Context, name: string): string => c.req.param(name) ?? "";

/** The Skills page: list, read, export, import, edit and delete skills. */
export function skillRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const skills = (): SkillStore => {
    if (!deps.skills) throw notFound("Skills are not available.");
    return deps.skills;
  };
  const SKILL_IMPORT_MAX_BYTES = 8_000_000;
  /** A skill with the plugin that owns it (null: standalone); built-in skills have no owner. */
  const owned = (s: SkillSummary): SkillSummary =>
    s.builtIn ? s : { ...s, plugin: deps.plugins?.owner("skill", s.id) ?? null };
  // The one route that takes a large body (a zip, as base64); the contract stops reading at the limit.
  const skillImport = {
    ...contract,
    maxBodyBytes: SKILL_IMPORT_MAX_BYTES,
    tooLargeMessage: "That skill is too large to import.",
  };
  mountRoute(app, skillsRoute, contract, () => ({ skills: skills().list().map(owned) }));
  mountRoute(app, exportSkillRoute, contract, (c, { query }) => {
    const found = skills().get(param(c, "id"), query.version);
    if (!found) throw notFound("That skill does not exist.");
    // A plugin's skill is called "plugin/skill"; the folder in the zip is the skill's own name.
    const name = found.skill.name.split("/").at(-1)!;
    const zip = exportZip(name, found.files, deps.clock.now());
    return c.body(zip as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${name}.zip"`,
    });
  });
  mountRoute(app, skillRoute, contract, (c, { query }) => {
    const found = skills().get(param(c, "id"), query.version);
    if (!found) throw notFound("That skill does not exist.");
    return { ...found, skill: owned(found.skill) };
  });
  mountRoute(app, importSkillRoute, skillImport, (_c, { body }) => {
    let files: unknown;
    if (typeof body.zip === "string") {
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(body.zip.replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
      } catch {
        throw badRequest("bad_request", "The zip must be base64.");
      }
      files = importZip(bytes);
    } else files = body.files;
    const saved = skills().save({ files, author: "user", note: "Imported", log: true });
    return { skill: owned(saved.skill) };
  });
  mountRoute(app, updateSkillRoute, contract, (c, { body: b }) => {
    const id = param(c, "id");
    const store_ = skills();
    const found = store_.get(id);
    if (!found) throw notFound("That skill does not exist.");
    if (b.files !== undefined && b.expectedVersion !== undefined && b.expectedVersion !== found.skill.version)
      throw new HttpError(409, "skill_changed", "The skill changed. Read it again before saving.");
    if (b.files !== undefined && b.restore !== undefined)
      throw badRequest("bad_request", "Send either files or restore, not both.");
    if (b.files !== undefined)
      store_.save({ files: b.files, author: "user", note: "Edited on the Skills page", log: true, expectId: id });
    if (b.restore !== undefined) {
      store_.restore(id, b.restore);
      deps.plugins?.syncSkill(id);
    }
    if (b.agents !== undefined) store_.setAgents(id, b.agents);
    return { skill: owned(store_.get(id)!.skill) };
  });
  mountRoute(app, deleteSkillRoute, contract, (c) => {
    if (!skills().remove(param(c, "id"))) throw notFound("That skill does not exist.");
    deps.plugins?.removeComponent("skill", param(c, "id"));
    return { ok: true } as const;
  });
}
