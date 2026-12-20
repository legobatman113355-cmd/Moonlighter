import { parse } from "yaml";

export type Area = "backend" | "frontend" | "database" | "integration";

export interface Milestone {
  id: string;
  title: string;
  area: Area;
  dependsOn: string[];
  acceptance: string[];
  body: string;
}

/** One local process the integration step starts. `cwd` is relative to the project. */
export interface RunService {
  name: string;
  command: string;
  cwd: string;
  port?: number;
  healthPath?: string;
  env?: Record<string, string>;
}

export interface RunE2e {
  command: string;
  cwd: string;
}

export interface RunSpec {
  services: RunService[];
  e2e?: RunE2e;
}

export interface BuildPlan {
  name: string;
  stack: Record<string, string>;
  deploy: Record<string, string>;
  env: Record<string, string[]>;
  schema: string;
  milestones: Milestone[];
  smokeTests: string[];
  run?: RunSpec;
}

export type OrderRule = "dependency-cycle" | "dependency-missing";

export class PlanOrderError extends Error {
  rule: OrderRule;

  constructor(rule: OrderRule, message: string) {
    super(message);
    this.name = "PlanOrderError";
    this.rule = rule;
  }
}

interface NumberedLine {
  text: string;
  no: number;
}

interface Section {
  title: string;
  lines: NumberedLine[];
}

const AREAS: readonly string[] = ["backend", "frontend", "database", "integration"];
const ID_PATTERN = /^[A-Za-z]+\d+$/;
const AREA_MARKER = "(area:";
const FENCE = "---";

function isArea(value: string): value is Area {
  return AREAS.includes(value);
}

function splitFrontMatter(lines: string[]): { yamlText: string; bodyStart: number } {
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0 || lines[first]?.trim() !== FENCE) {
    throw new Error("Missing front matter: the plan must start with a '---' line");
  }
  const close = lines.findIndex((line, index) => index > first && line.trim() === FENCE);
  if (close < 0) {
    throw new Error(`Front matter starting on line ${first + 1} is not closed by a '---' line`);
  }
  return { yamlText: lines.slice(first + 1, close).join("\n"), bodyStart: close + 1 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringRecord(value: unknown, field: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error(`Front matter field '${field}' must be a mapping`);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = String(entry);
  }
  return result;
}

function toEnvRecord(value: unknown): Record<string, string[]> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error("Front matter field 'env' must be a mapping");
  const result: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(entry)) {
      throw new Error(`Front matter field 'env.${key}' must be a list`);
    }
    result[key] = entry.map(String);
  }
  return result;
}

function optionalText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

function parseService(value: unknown, index: number): RunService {
  if (!isRecord(value)) throw new Error(`Front matter field 'run.services' entry ${index + 1} must be a mapping`);
  const service: RunService = {
    name: optionalText(value.name) ?? "",
    command: optionalText(value.command) ?? "",
    cwd: optionalText(value.cwd) ?? ".",
  };
  if (typeof value.port === "number") service.port = value.port;
  const healthPath = optionalText(value.healthPath);
  if (healthPath !== undefined) service.healthPath = healthPath;
  if (isRecord(value.env)) service.env = toStringRecord(value.env, "run.services.env");
  return service;
}

function parseRun(value: unknown): RunSpec | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error("Front matter field 'run' must be a mapping");
  const services = value.services ?? [];
  if (!Array.isArray(services)) throw new Error("Front matter field 'run.services' must be a list");
  const run: RunSpec = { services: services.map((entry, index) => parseService(entry, index)) };
  if (value.e2e !== undefined && value.e2e !== null) {
    if (!isRecord(value.e2e)) throw new Error("Front matter field 'run.e2e' must be a mapping");
    run.e2e = { command: optionalText(value.e2e.command) ?? "", cwd: optionalText(value.e2e.cwd) ?? "." };
  }
  return run;
}

type FrontMatter = Pick<BuildPlan, "name" | "stack" | "deploy" | "env"> & { run: RunSpec | undefined };

function parseFrontMatter(yamlText: string): FrontMatter {
  let data: unknown;
  try {
    data = parse(yamlText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid YAML in front matter: ${reason}`);
  }
  if (!isRecord(data)) throw new Error("Front matter must be a YAML mapping");
  if (typeof data.name !== "string" || data.name.trim() === "") {
    throw new Error("Front matter is missing 'name'");
  }
  return {
    name: data.name,
    stack: toStringRecord(data.stack, "stack"),
    deploy: toStringRecord(data.deploy, "deploy"),
    env: toEnvRecord(data.env),
    run: parseRun(data.run),
  };
}

function splitSections(lines: string[], bodyStart: number): Section[] {
  const sections: Section[] = [];
  let current: Section | undefined;
  for (let index = bodyStart; index < lines.length; index += 1) {
    const text = lines[index] ?? "";
    if (text.startsWith("## ")) {
      current = { title: text.slice(3).trim().toLowerCase(), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push({ text, no: index + 1 });
    }
  }
  return sections;
}

function bulletText(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith("- ") ? trimmed.slice(2).trim() : undefined;
}

function parseBullets(lines: NumberedLine[]): string[] {
  const bullets: string[] = [];
  for (const line of lines) {
    const bullet = bulletText(line.text);
    if (bullet) bullets.push(bullet);
  }
  return bullets;
}

function parseHeading(heading: NumberedLine): { id: string; title: string; area: Area } {
  const raw = heading.text.slice(4).trim();
  const areaStart = raw.toLowerCase().lastIndexOf(AREA_MARKER);
  const areaEnd = areaStart < 0 ? -1 : raw.indexOf(")", areaStart);
  if (areaStart < 0 || areaEnd < 0) {
    throw new Error(`Line ${heading.no}: milestone heading "${raw}" has no "(area: ...)"`);
  }
  const area = raw.slice(areaStart + AREA_MARKER.length, areaEnd).trim().toLowerCase();
  const [id = "", ...titleWords] = raw.slice(0, areaStart).trim().split(/\s+/);
  if (!ID_PATTERN.test(id)) {
    throw new Error(`Line ${heading.no}: milestone heading "${raw}" has no id such as "M1"`);
  }
  if (!isArea(area)) {
    throw new Error(`Line ${heading.no}: unknown area "${area}" for milestone ${id}`);
  }
  return { id, title: titleWords.join(" "), area };
}

function parseDependsOn(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "none") return [];
  return trimmed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function parseMilestone(heading: NumberedLine, lines: NumberedLine[]): Milestone {
  const { id, title, area } = parseHeading(heading);
  let dependsOn: string[] | undefined;
  const acceptance: string[] = [];
  let inAcceptance = false;
  for (const { text } of lines) {
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("depends on:")) {
      dependsOn = parseDependsOn(trimmed.slice("depends on:".length));
      inAcceptance = false;
    } else if (lower === "acceptance:") {
      inAcceptance = true;
    } else if (inAcceptance) {
      const bullet = bulletText(text);
      if (bullet) acceptance.push(bullet);
    }
  }
  if (dependsOn === undefined) {
    throw new Error(`Line ${heading.no}: milestone ${id} is missing a "Depends on:" line`);
  }
  const body = lines
    .map((line) => line.text.trim())
    .join("\n")
    .trim();
  return { id, title, area, dependsOn, acceptance, body };
}

function parseMilestones(lines: NumberedLine[]): Milestone[] {
  const milestones: Milestone[] = [];
  let heading: NumberedLine | undefined;
  let chunk: NumberedLine[] = [];
  const flush = (): void => {
    if (heading) milestones.push(parseMilestone(heading, chunk));
  };
  for (const line of lines) {
    if (line.text.startsWith("### ")) {
      flush();
      heading = line;
      chunk = [];
    } else {
      chunk.push(line);
    }
  }
  flush();
  return milestones;
}

function findSection(sections: Section[], title: string): NumberedLine[] {
  return sections.find((section) => section.title === title)?.lines ?? [];
}

export function parsePlan(text: string): BuildPlan {
  const lines = text.split(/\r?\n/);
  const { yamlText, bodyStart } = splitFrontMatter(lines);
  const { run, ...front } = parseFrontMatter(yamlText);
  const sections = splitSections(lines, bodyStart);
  return {
    ...front,
    ...(run === undefined ? {} : { run }),
    schema: findSection(sections, "schema")
      .map((line) => line.text)
      .join("\n")
      .trim(),
    milestones: parseMilestones(findSection(sections, "milestones")),
    smokeTests: parseBullets(findSection(sections, "smoke tests")),
  };
}

function assertDependenciesExist(milestones: Milestone[]): void {
  const ids = new Set(milestones.map((milestone) => milestone.id));
  for (const milestone of milestones) {
    for (const dependency of milestone.dependsOn) {
      if (!ids.has(dependency)) {
        throw new PlanOrderError(
          "dependency-missing",
          `Milestone ${milestone.id} depends on unknown milestone ${dependency}`,
        );
      }
    }
  }
}

export function orderMilestones(plan: BuildPlan): Milestone[] {
  assertDependenciesExist(plan.milestones);
  const ordered: Milestone[] = [];
  const done = new Set<string>();
  let remaining = [...plan.milestones];
  while (remaining.length > 0) {
    const next = remaining.find((milestone) =>
      milestone.dependsOn.every((dependency) => done.has(dependency)),
    );
    if (!next) {
      const ids = remaining.map((milestone) => milestone.id).join(", ");
      throw new PlanOrderError("dependency-cycle", `Dependency cycle among milestones: ${ids}`);
    }
    ordered.push(next);
    done.add(next.id);
    remaining = remaining.filter((milestone) => milestone !== next);
  }
  return ordered;
}
