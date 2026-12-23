import { GH_ACTION, PROMOTE_KIND } from '../shared/engineCapabilities/loop';

/** The effects that act on a ticket run's own issue, draft PR or epic. */
export const TICKET_RUN_EFFECTS: ReadonlySet<string> = new Set([GH_ACTION.updateIssueBody, GH_ACTION.markReady, GH_ACTION.publishPrBody, PROMOTE_KIND]);
