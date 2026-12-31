"""Widget catalog (requirements v1.1 U5).

Every widget declares what it measures, over which time range, with which denominator, who may see
it, and where to drill down. Widgets whose data does not exist yet are listed as unavailable with
the phase that will supply it, so the catalog never shows invented numbers.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

Kind = Literal["kpi", "ratio", "breakdown", "series", "list", "checklist", "alerts"]
Size = Literal["s", "m", "l"]
Category = Literal[
    "workspace", "security", "developers", "agents", "calls", "campaigns", "results", "billing"
]


@dataclass(frozen=True)
class WidgetDef:
    id: str
    title: str
    category: Category
    description: str
    kind: Kind
    permission: str
    default_size: Size = "s"
    unit: str | None = None
    measurement: str = ""
    time_range: str | None = None
    denominator: str | None = None
    drill_href: str | None = None
    available_in: str | None = None  # None means available now

    @property
    def available(self) -> bool:
        return self.available_in is None


P4 = "Calling and campaigns (phase 4)"
P5 = "Results and billing (phase 5)"
P6 = "Media layer (phase 6)"

CATALOG: tuple[WidgetDef, ...] = (
    # ---- available now (identity, access and developer data)
    WidgetDef(
        "workspace_readiness",
        "Workspace setup",
        "workspace",
        "What is left before your team can work safely in this workspace.",
        "checklist",
        "org.read",
        "l",
        measurement="Live checks of your two-step verification, invited teammates and API keys.",
        drill_href="/app/security",
    ),
    WidgetDef(
        "members_total",
        "Members",
        "workspace",
        "People who can sign in to this workspace.",
        "kpi",
        "members.read",
        unit="people",
        measurement="Current memberships.",
        drill_href="/app/members",
    ),
    WidgetDef(
        "members_by_role",
        "Members by role",
        "workspace",
        "How access is spread across owners, admins, operators and viewers.",
        "breakdown",
        "members.read",
        "m",
        unit="people",
        measurement="Current memberships grouped by role.",
        denominator="all members",
        drill_href="/app/members",
    ),
    WidgetDef(
        "invitations_pending",
        "Pending invitations",
        "workspace",
        "Invitations sent that have not been accepted, revoked or expired.",
        "kpi",
        "members.manage",
        unit="invitations",
        measurement="Open invitations that have not expired.",
        drill_href="/app/members",
    ),
    WidgetDef(
        "mfa_coverage",
        "Two-step verification",
        "security",
        "Share of members who protect their account with an authenticator app.",
        "ratio",
        "members.manage",
        unit="%",
        measurement="Members with two-step verification on ÷ all members.",
        denominator="all members",
        drill_href="/app/members",
    ),
    WidgetDef(
        "my_sessions",
        "Your signed-in devices",
        "security",
        "Browsers and devices where you are signed in right now.",
        "kpi",
        "org.read",
        unit="sessions",
        measurement="Your sessions that are not revoked or expired.",
        drill_href="/app/security",
    ),
    WidgetDef(
        "api_keys_active",
        "Active API keys",
        "developers",
        "Keys that can call the API right now.",
        "kpi",
        "developers.read",
        unit="keys",
        measurement="Keys that are not revoked and not expired.",
        drill_href="/app/developers",
    ),
    WidgetDef(
        "api_requests_7d",
        "API requests",
        "developers",
        "Requests made with this workspace's API keys, per day.",
        "series",
        "developers.read",
        "m",
        unit="requests",
        measurement="Logged API-key requests per calendar day (Asia/Kolkata); errors are 4xx and 5xx.",
        time_range="last 7 days",
        drill_href="/app/developers",
    ),
    WidgetDef(
        "api_error_rate_7d",
        "API error rate",
        "developers",
        "Share of API-key requests that failed.",
        "ratio",
        "developers.read",
        unit="%",
        measurement="4xx and 5xx responses ÷ all API-key requests.",
        time_range="last 7 days",
        denominator="all API-key requests",
        drill_href="/app/developers",
    ),
    WidgetDef(
        "recent_activity",
        "Recent activity",
        "security",
        "The latest privileged changes in this workspace.",
        "list",
        "audit.read",
        "m",
        measurement="Newest audit events (members, invitations, API keys, workspace).",
        drill_href="/app/security",
    ),
    WidgetDef(
        "operational_alerts",
        "Needs attention",
        "security",
        "Problems you can fix now, such as members without two-step verification or expiring keys.",
        "alerts",
        "org.read",
        "m",
        measurement="Members without two-step verification, keys expiring within 14 days, "
        "invitations expiring within 48 hours. Each alert is shown only to people who can act on it.",
    ),
    # ---- agents (phase 3)
    WidgetDef(
        "agents_published",
        "Published agents",
        "agents",
        "Agents with a published version that are not paused or archived.",
        "kpi",
        "agent.read",
        measurement="Agents whose newest deployment points at a published version and that are not paused. "
        "Until calling arrives, published versions answer rehearsals only.",
        drill_href="/app/agents?status=live",
    ),
    WidgetDef(
        "agents_draft",
        "Unpublished changes",
        "agents",
        "Agents whose draft differs from what is published, or that were never published.",
        "kpi",
        "agent.read",
        measurement="Compares what the draft would deploy (approved facts and rules only) with the live "
        "version. Archived agents are not counted.",
        drill_href="/app/agents",
    ),
    WidgetDef(
        "agent_health",
        "Agent health",
        "agents",
        "Publish blockers and warnings for each agent, worst first.",
        "list",
        "agent.read",
        "m",
        measurement="The same checks that run before publishing, against current connections. Shows up to "
        "8 agents; archived agents are excluded.",
        denominator="agents (not archived)",
        drill_href="/app/agents",
    ),
    # ---- catalog entries whose data arrives in later phases (v1.1 U5.4 items 1-29)
    WidgetDef(
        "calls_active",
        "Active calls",
        "calls",
        "Calls in progress against your concurrency limit.",
        "ratio",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "calls_total",
        "Total calls",
        "calls",
        "Calls attempted in the selected range.",
        "kpi",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "calls_answered",
        "Answered calls",
        "calls",
        "Calls the other side picked up.",
        "ratio",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "calls_missed",
        "Missed calls",
        "calls",
        "Inbound calls nobody answered.",
        "kpi",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "outcomes_successful",
        "Successful outcomes",
        "results",
        "Calls that reached the goal you defined.",
        "kpi",
        "leads.read",
        available_in=P4,
    ),
    WidgetDef(
        "outcomes_failed",
        "Failed outcomes",
        "results",
        "Calls that ended without the goal.",
        "kpi",
        "leads.read",
        available_in=P4,
    ),
    WidgetDef(
        "lead_conversion",
        "Lead conversion",
        "results",
        "Qualified leads ÷ connected calls.",
        "ratio",
        "leads.read",
        available_in=P5,
    ),
    WidgetDef(
        "conversation_trend",
        "Conversation volume",
        "results",
        "Conversations per day.",
        "series",
        "calls.read",
        "m",
        available_in=P5,
    ),
    WidgetDef(
        "outcome_breakdown",
        "Outcome breakdown",
        "results",
        "Conversations by outcome.",
        "breakdown",
        "leads.read",
        "m",
        available_in=P5,
    ),
    WidgetDef(
        "conversion_funnel",
        "Conversion funnel",
        "results",
        "Attempted → connected → qualified → booked.",
        "breakdown",
        "leads.read",
        "l",
        available_in=P5,
    ),
    WidgetDef(
        "call_duration_avg",
        "Average call duration",
        "calls",
        "Mean length of connected calls.",
        "kpi",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "response_latency",
        "Response latency",
        "calls",
        "Time from caller speech end to agent speech start.",
        "series",
        "calls.read",
        "m",
        available_in=P6,
    ),
    WidgetDef(
        "bookings",
        "Bookings",
        "results",
        "Appointments confirmed by a calendar receipt.",
        "kpi",
        "leads.read",
        available_in=P5,
    ),
    WidgetDef(
        "booking_conversion",
        "Booking conversion",
        "results",
        "Bookings ÷ connected calls.",
        "ratio",
        "leads.read",
        available_in=P5,
    ),
    WidgetDef(
        "campaigns_active",
        "Active campaigns",
        "campaigns",
        "Campaigns currently dialing.",
        "kpi",
        "campaigns.read",
        available_in=P4,
    ),
    WidgetDef(
        "campaign_progress",
        "Campaign progress",
        "campaigns",
        "Contacts reached ÷ eligible contacts.",
        "ratio",
        "campaigns.read",
        "m",
        available_in=P4,
    ),
    WidgetDef(
        "campaign_connect_rate",
        "Campaign connect rate",
        "campaigns",
        "Connected ÷ attempted campaign calls.",
        "ratio",
        "campaigns.read",
        available_in=P4,
    ),
    WidgetDef(
        "contacts_queued",
        "Queued contacts",
        "campaigns",
        "Contacts waiting for their next permitted call window.",
        "kpi",
        "campaigns.read",
        available_in=P4,
    ),
    WidgetDef(
        "consent_exclusions",
        "Consent and DNC exclusions",
        "campaigns",
        "Contacts blocked by missing consent or do-not-call.",
        "kpi",
        "campaigns.read",
        available_in=P4,
    ),
    WidgetDef(
        "call_retries",
        "Retries",
        "calls",
        "Calls scheduled again for an approved reason.",
        "kpi",
        "calls.read",
        available_in=P4,
    ),
    WidgetDef(
        "recent_conversations",
        "Recent conversations",
        "results",
        "Newest conversations with outcome.",
        "list",
        "calls.read",
        "m",
        available_in=P5,
    ),
    WidgetDef(
        "top_agents",
        "Top agents",
        "agents",
        "Agents ranked by verified outcomes.",
        "list",
        "agent.read",
        "m",
        available_in=P5,
    ),
    WidgetDef(
        "wallet_balance",
        "Wallet balance",
        "billing",
        "Available balance in rupees after holds.",
        "kpi",
        "billing.read",
        available_in=P5,
    ),
    WidgetDef(
        "usage_cost",
        "Usage cost",
        "billing",
        "Finalised ledger debits in the selected range.",
        "kpi",
        "billing.read",
        available_in=P5,
    ),
    WidgetDef(
        "spend_breakdown",
        "Spend by agent and campaign",
        "billing",
        "Where usage cost went.",
        "breakdown",
        "billing.read",
        "m",
        available_in=P5,
    ),
    WidgetDef(
        "integration_health",
        "Webhook and integration health",
        "developers",
        "Delivery success and failures per endpoint.",
        "list",
        "developers.read",
        "m",
        available_in=P5,
    ),
)

BY_ID: dict[str, WidgetDef] = {w.id: w for w in CATALOG}

DEFAULT_LAYOUT: dict[str, list[tuple[str, Size]]] = {
    "manager": [
        ("workspace_readiness", "l"),
        ("members_total", "s"),
        ("mfa_coverage", "s"),
        ("invitations_pending", "s"),
        ("api_keys_active", "s"),
        ("operational_alerts", "m"),
        ("api_requests_7d", "m"),
        ("recent_activity", "m"),
        ("api_error_rate_7d", "s"),
        ("my_sessions", "s"),
        ("agents_published", "s"),
        ("agents_draft", "s"),
        ("agent_health", "m"),
    ],
    "member": [
        ("workspace_readiness", "l"),
        ("members_total", "s"),
        ("my_sessions", "s"),
        ("members_by_role", "m"),
        ("operational_alerts", "m"),
        ("agents_published", "s"),
        ("agent_health", "m"),
    ],
}
