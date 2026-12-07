import { isPinScheduleActive, validatePinScheduleJson } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startSignedIn, type TestServer } from "./helpers/server.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("Space Blueprints, Static Export & Scheduled Pinning", () => {
  it("lists built-in and Skill blueprints, creates Spaces from blueprints, and exports Markdown & HTML", async () => {
    server = await startSignedIn();
    const { skills } = server.host.plane;

    // Register a custom Skill carrying a Canvas Space blueprint
    const customSkill = skills.save({
      author: "user",
      note: "Add study planner blueprint",
      log: false,
      files: [
        {
          path: "SKILL.md",
          encoding: "text",
          content: "---\nname: study-planner-skill\ndescription: Study planner blueprint\n---\n\n# Study Planner\n",
        },
        {
          path: "space-blueprint.json",
          encoding: "text",
          content: JSON.stringify({
            name: "Study Planner",
            description: "Custom Skill canvas blueprint",
            viewKind: "canvas",
            tags: ["study"],
            canvasFile: "canvas.html",
            dataModel: { hoursGoal: 12 },
          }),
        },
        {
          path: "canvas.html",
          encoding: "text",
          content: "<div id='study-root'>Study Planner Skill Canvas</div>",
        },
      ],
    });

    const listRes = await server.client.get("/api/spaces/blueprints");
    expect(listRes.status).toBe(200);
    const ids = (listRes.body.blueprints as { id: string }[]).map((b) => b.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "builtin:trip-planner",
        "builtin:project-board",
        "builtin:budget-calculator",
        `skill:${customSkill.skill.id}`,
      ]),
    );

    // Create a Space from the Skill Canvas blueprint
    const createdSkillSpace = await server.client.post("/api/spaces", {
      title: "CS101 Exam Prep",
      blueprintId: `skill:${customSkill.skill.id}`,
    });
    expect(createdSkillSpace.status).toBe(201);
    expect(createdSkillSpace.body.space.space.viewKind).toBe("canvas");
    expect(createdSkillSpace.body.space.canvasHtml).toContain("Study Planner Skill Canvas");
    expect(createdSkillSpace.body.space.dataModel).toEqual({ hoursGoal: 12 });

    const spaceId = createdSkillSpace.body.space.space.id as string;

    // Create from built-in A2UI blueprint
    const createdTrip = await server.client.post("/api/spaces", {
      title: "Osaka Weekend",
      blueprintId: "builtin:trip-planner",
    });
    expect(createdTrip.status).toBe(201);
    expect(createdTrip.body.space.space.viewKind).toBe("a2ui");
    expect(createdTrip.body.space.components.length).toBeGreaterThan(2);

    // Unknown blueprint returns 404
    const missingBp = await server.client.post("/api/spaces", {
      title: "Nope",
      blueprintId: "skill:does-not-exist",
    });
    expect(missingBp.status).toBe(404);

    // Export Markdown
    const mdRes = await server.client.raw("GET", `/api/spaces/${spaceId}/export?format=md`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toContain("text/markdown");
    expect(mdRes.headers.get("content-disposition")).toContain("cs101-exam-prep.md");
    const mdBody = await mdRes.text();
    expect(mdBody).toContain("# CS101 Exam Prep");
    expect(mdBody).toContain('"hoursGoal": 12');

    // Export standalone HTML with strict CSP + read-only window.rei shim
    const htmlRes = await server.client.raw("GET", `/api/spaces/${spaceId}/export?format=html`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-disposition")).toContain("cs101-exam-prep.html");
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain("Content-Security-Policy");
    expect(htmlBody).toContain("Static HTML export is read-only.");
    expect(htmlBody).toContain("Study Planner Skill Canvas");

    // Invalid export format fails schema validation
    const badFmt = await server.client.get(`/api/spaces/${spaceId}/export?format=pdf`);
    expect(badFmt.status).toBe(400);
  });

  it("evaluates and validates Pin Schedules accurately", () => {
    // 2026-06-15 is Monday (day 1)
    const mondayMorning = new Date("2026-06-15T10:30:00Z").getTime();
    const mondayNight = new Date("2026-06-15T22:00:00Z").getTime();
    const tuesdayMorning = new Date("2026-06-16T10:30:00Z").getTime();

    expect(isPinScheduleActive(null, mondayMorning, "UTC")).toBe(true);
    expect(isPinScheduleActive("{bad json", mondayMorning, "UTC")).toBe(false);

    const sched = JSON.stringify({
      days: [1, 3, 5],
      startTime: "09:00",
      endTime: "18:00",
      startDate: "2026-06-01",
      endDate: "2026-06-30",
      timeZone: "UTC",
    });
    expect(validatePinScheduleJson(sched)).toBe(sched);
    expect(isPinScheduleActive(sched, mondayMorning, "UTC")).toBe(true);
    expect(isPinScheduleActive(sched, mondayNight, "UTC")).toBe(false);
    expect(isPinScheduleActive(sched, tuesdayMorning, "UTC")).toBe(false);

    // Date bounds check
    const julyFirst = new Date("2026-07-01T10:30:00Z").getTime();
    expect(isPinScheduleActive(sched, julyFirst, "UTC")).toBe(false);

    // Validation throws descriptive errors
    expect(() => validatePinScheduleJson("{nope")).toThrow(/valid JSON/);
    expect(() => validatePinScheduleJson(JSON.stringify({ days: [9] }))).toThrow(/0 \(Sun\) and 6 \(Sat\)/);
    expect(() => validatePinScheduleJson(JSON.stringify({ startTime: "9:00" }))).toThrow(/HH:MM/);
    expect(() => validatePinScheduleJson(JSON.stringify({ startDate: "2026/06/01" }))).toThrow(/YYYY-MM-DD/);
  });
});
