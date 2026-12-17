type Fetch = typeof fetch;

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  path: string;
  line: number | null;
}

export interface FileCoverage {
  path: string;
  coverage: number;
  uncoveredLines: number;
}

export class SonarClient {
  constructor(
    private readonly url: string,
    private readonly projectKey: string,
    private readonly token: string | undefined,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async get(path: string, params: Record<string, string>): Promise<any> {
    const response = await this.fetchImpl(`${this.url}${path}?${new URLSearchParams(params)}`, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`SonarQube ${path} answered ${response.status}`);
    return response.json();
  }

  async openIssues(): Promise<SonarIssue[]> {
    const body = await this.get("/api/issues/search", {
      componentKeys: this.projectKey,
      resolved: "false",
      ps: "500",
    });
    return (body.issues ?? []).map((issue: any) => ({
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity ?? "MAJOR",
      type: issue.type ?? "CODE_SMELL",
      message: issue.message ?? "",
      path: String(issue.component).replace(`${this.projectKey}:`, ""),
      line: issue.line ?? null,
    }));
  }

  async fileCoverage(): Promise<FileCoverage[]> {
    const body = await this.get("/api/measures/component_tree", {
      component: this.projectKey,
      metricKeys: "coverage,uncovered_lines",
      qualifiers: "FIL",
      ps: "500",
    });
    return (body.components ?? []).flatMap((file: any) => {
      const value = (metric: string) => file.measures?.find((m: any) => m.metric === metric)?.value;
      if (value("coverage") === undefined) return [];
      return [{ path: file.path, coverage: Number(value("coverage")), uncoveredLines: Number(value("uncovered_lines") ?? 0) }];
    });
  }

  /** Gate status of a pull request, or null until SonarQube has analysed exactly `sha`. */
  async pullRequestGate(pr: number, sha: string): Promise<"OK" | "ERROR" | null> {
    const list = await this.get("/api/project_pull_requests/list", { project: this.projectKey });
    const entry = (list.pullRequests ?? []).find((p: any) => String(p.key) === String(pr));
    if (entry?.commit?.sha !== sha) return null;
    const body = await this.get("/api/qualitygates/project_status", {
      projectKey: this.projectKey,
      pullRequest: String(pr),
    });
    const status = body.projectStatus?.status;
    return status === "OK" || status === "ERROR" ? status : null;
  }
}
