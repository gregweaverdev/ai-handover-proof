export type Status = "pass" | "fail" | "error" | "skipped";

export interface Attempt {
  role: "Stranger" | "User A" | "User B";
  surface: "UI" | "API";
  action: string;
  outcome: string;
  blocked: boolean;
}

export interface CheckResult {
  id: string;
  title: string;
  kind: "behavioural" | "static";
  status: Status;
  summary: string;
  controlArea: string;
  mappings: string[];
  attempts?: Attempt[];
  findings?: Finding[];
}

export interface Finding {
  rule: string;
  file: string;
  line: number;
  message: string;
}

export interface Account {
  email: string;
  password: string;
}

export interface HandoverConfig {
  project: string;
  target: {
    baseUrl: string;
    demo?: { enabled: boolean; mode?: "faulty" | "hardened"; port?: number };
  };
  accounts: { userA: Account; userB: Account };
  selectors: {
    loginEmail: string;
    loginPassword: string;
    loginSubmit: string;
    signupEmail: string;
    signupPassword: string;
    signupInvite: string;
    signupSubmit: string;
    signupResult: string;
    editBody: string;
    editSubmit: string;
    deleteSubmit: string;
  };
  paths: {
    login: string;
    workspace: string;
    signup: string;
    signupApi: string;
    recordPage: string;
    recordApi: string;
    /** Optional JSON endpoint that lists private workspace data. Probed by B2 only when set. */
    workspaceApi?: string;
  };
  record: {
    id?: string;
    ownerMarker: string;
    editMarker: string;
    /** Other private strings that must never appear to the wrong role, such as a second user's note text. */
    extraMarkers?: string[];
  };
  signup: { inviteOnly: boolean };
  staticScan: { enabled: boolean; dir: string; ignoreFile?: string };
}
