declare namespace Cloudflare {
  interface Env {
    NOTEBOOK_LEARN_PROFILE?: string;
    NOTEBOOK_LEARN_PROFILE_WEEKLY?: string;
    NOTEBOOK_CANONICAL_PROFILE_WEEKLY?: string;
    NOTEBOOK_SHARED_PROFILE_SNAPSHOT?: string;
    NOTEBOOK_LEARN_PROFILE_CHOICE?: string;
    NOTEBOOK_LEARN_PROFILE_MANUAL?: string;
    NOTEBOOK_LEARN_PROFILE_AUTHOR?: string;
    NOTEBOOK_LEARN_PROFILE_ACTIVATION?: string;
    APP_ENV?:string;
    AI_JOBS_DAILY_CAP?:string;
    ASSESSMENT_ADMISSION_PAUSED?:string;
    LANGUAGE_RECALL_PAUSED?:string;
    LEARN_LOCAL_FRACTION_REVIEW?:string;
    INDEPENDENT_TRANSFER_PILOT?:string;
    INDEPENDENT_TRANSFER_SUBJECT_ID?:string;
    INDEPENDENT_TRANSFER_OWNER_ID?:string;
    INDEPENDENT_TRANSFER_ACTIVATION?:string;
    ADAPTIVE_PILOT_SUBJECT_ID?:string;
    AI_COST_ALERT_USD?:string;
    AI_PRICE_TABLE?:string;
    AI_QUEUE?:Queue;
    OPENAI_API_KEY?: string;
    /** Encrypted Worker secret for the one-time synthetic QA render. */
    GOAL_LISTEN_RENDER_GRANT?: string;
    GOAL_LISTEN_PUBLISH_GRANT?: string;
    OPENAI_GOAL_LISTEN_BOOK_PINS?: string;
    OPENAI_GOAL_LISTEN_DAILY_PINS?: string;
    GOAL_MANDARIN_CAFE_SKILL_PIN?: string;
    GOAL_GERMAN_BAKERY_SKILL_PIN?: string;
    GOAL_GERMAN_BAKERY_SEED_PIN?: string;
    SPEAKING_ENABLED?: string;
    SPEAKING_PRIVACY_VERIFIED?: string;
    SPEAKING_ENDPOINT_ZDR_VERIFIED?: string;
    SPEAKING_PER_LEARNER?: string;
    SPEAKING_PER_DAY?: string;
    SPEAKING_ROOM?: DurableObjectNamespace;
    /** Profile Speaking gate (docs/ops/SPEAKING-OWNER-PILOT.md). */
    SPEAKING_OWNER_PILOT?: string;
    SPEAKING_OWNER_PROFILE_ID?: string;
    SPEAKING_OWNER_ACCOUNT_ID?: string;
    SPEAKING_OWNER_SUBJECT_ID?: string;
    SPEAKING_OWNER_FIRST_SPEAK?: string;
    SPEAKING_OWNER_OPENAI_PROJECT?: string;
    SPEAKING_OWNER_RETENTION?: string;
    SPEAKING_OWNER_PER_DAY?: string;
    /** Automatic short-clip feedback for eligible calls with profile consent. Set to true to enable. */
    SPEAKING_AUDIO_FEEDBACK?: string;
    OPENAI_SPEECH_MAX_PER_JOB?: string;
    OPENAI_REALTIME_TTS_SUBJECT_IDS?: string;
    HOUSEHOLD_LIMITER?: RateLimit;
    OPENAI_ENABLED?: string;
    GOAL_ASSIGNMENT_WRITER?: string;
    GOAL_ASSIGNMENT_DAILY_FROM_DAY?: string;
    ASSETS?: Fetcher;
    DB?: D1Database;
    BUCKET?: R2Bucket;
    /** Learners' photos of handwritten work; objects expire after 30 days (bucket lifecycle). */
    UPLOADS?: R2Bucket;
    APP_ORIGIN?: string;
    APP_VERSION?: string;
    APP_COMMIT?: string;
    DEPLOYMENT_ID?: string;
    ENVIRONMENT?: string;
    STAGING_SPIKE_LOCKDOWN?: string;
    MCP_ENABLED?:string;
    BETTER_AUTH_SECRET?: string;
    BOOTSTRAP_ADMIN_EMAIL?: string;
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    HOUSEHOLD_GATE?: string;
    APP_ACCESS_AUD?: string;
    PROFILE_COOKIE_SECRET?: string;
    HOUSEHOLD_PASSPHRASE_SHA256?: string;
    HOUSEHOLD_LEGACY_PROFILE_IDS?: string;
    ACCESS_TEAM_DOMAIN?: string;
    AUTOMATION_ACCESS_AUD?: string;
    AUTOMATION_CLIENTS?: string;
    KNOWLEDGE_READER_CLIENT?: string;
    KNOWLEDGE_BUNDLE_OWNER?: string;
    LH_WEEKLY_NOTEBOOK_SOURCE_ROTATION?: string;
    LH_WEEKLY_AI_REFERENCES?: string;
    LH_WEEKLY_AI_REFERENCE_NOTEBOOK_ID?: string;
    LH_WEEKLY_PUBLIC_DISCOVERY_PROPOSALS?: string;
    LH_WEEKLY_VERSIONED_PUBLIC_FEEDS?: string;
    KNOWLEDGE_READER_ACCESS_AUD?: string;
  }
}
