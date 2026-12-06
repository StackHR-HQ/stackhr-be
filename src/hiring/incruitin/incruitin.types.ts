export type IncruitinRole = 'owner' | 'admin' | 'staff';

export interface IncruitinStaffSwitches {
  canEditJobs?: boolean;
  canPublishJobs?: boolean;
  canMoveCandidates?: boolean;
  canDisqualifyCandidates?: boolean;
  canConfirmHires?: boolean;
  canExportCandidates?: boolean;
  canDeleteCandidates?: boolean;
}

export interface CreateIncruitinAccountPayload {
  external_org_id: string;
  company: {
    name: string;
    work_email_domain?: string;
    country?: string;
    state?: string;
    city?: string;
    industry?: string[];
    website?: string;
  };
  owner: {
    external_user_id: string;
    email: string;
    first_name: string;
    last_name: string;
    timezone?: string;
  };
}

export interface IncruitinAccountResponse {
  account_id: string;
  external_org_id: string;
  state?: 'active' | 'link_pending' | 'unlinked';
  owner?: {
    user_id: string;
    external_user_id: string;
    role: IncruitinRole;
  };
  company?: {
    state?: 'verified' | 'not_verified';
    verification?: { next?: string };
  };
  careers_page?: string | null;
}

export interface AddIncruitinUserPayload {
  external_user_id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: IncruitinRole;
  timezone?: string;
  switches?: IncruitinStaffSwitches;
}

export interface IncruitinUserResponse {
  user_id: string;
  external_user_id: string;
  role: IncruitinRole;
  state?: 'active' | 'link_pending' | 'removed';
}

export interface IncruitinLoginLinkResponse {
  url: string;
  expires_at: string;
}

export interface IncruitinOrgUnit {
  external_id: string;
  name: string;
  parent_external_id: string | null;
}

export interface IncruitinOrgPerson {
  external_id: string;
  name: string;
  title: string;
  unit_external_id: string | null;
}

export interface IncruitinOrgSnapshotPayload {
  units: IncruitinOrgUnit[];
  people: IncruitinOrgPerson[];
}

export interface IncruitinDocumentLinkResponse {
  download_url: string;
  file_token?: string;
  expires_at?: string;
}

export interface IncruitinEventSubject {
  type: string;
  id: string;
  sequence?: number;
}

export interface IncruitinEventEnvelope<TData = Record<string, unknown>> {
  id: string;
  type: string;
  api_version: string;
  occurred_at: string;
  created_at?: string;
  account_id: string;
  external_org_id?: string;
  subject?: IncruitinEventSubject;
  data: TData;
}

export interface CandidateHiredDocumentRef {
  /** Typically "cv" or "offer_letter". */
  kind: string;
  filename: string;
  content_type: string;
  link: string;
}

export interface CandidateHiredData {
  hire_id: string;
  job_id: string;
  external_job_id?: string | null;
  application_id?: string | null;
  person: {
    first_name: string;
    last_name: string;
    email: string;
    phone?: string | null;
  };
  role: {
    job_title: string;
    employment_type: string;
    start_date: string;
    contract_end_date?: string | null;
    department?: {
      org_unit_external_id?: string | null;
      name?: string | null;
    } | null;
    reporting_manager?: {
      person_external_id?: string | null;
      name?: string | null;
    } | null;
    work_location?: string | null;
    work_type?: string | null;
  };
  hints?: {
    agreement_type?: string | null;
    probation_period?: string | null;
    reference_code?: string | null;
  } | null;
  documents?: CandidateHiredDocumentRef[];
  source?: {
    origin?: string | null;
    channel?: string | null;
    applied_at?: string | null;
  } | null;
  confirmed_by?: {
    user_id?: string | null;
    external_user_id?: string | null;
  } | null;
  confirmed_at?: string | null;
}

export interface CandidateHireCancelledData {
  hire_id?: string;
  job_id?: string;
  candidate_id?: string;
  reason?: string | null;
}

export interface IncruitinEventsListResponse {
  events: IncruitinEventEnvelope[];
  next_cursor: string | null;
}

export class IncruitinApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly reason?: string,
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'IncruitinApiError';
  }
}
