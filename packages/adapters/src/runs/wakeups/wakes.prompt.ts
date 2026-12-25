export function ticketWakePrompt(ticket: string): string {
  return `Work on ticket ${ticket}. Read it with ticket_get. Keep progress in ticket comments and update its status with ticket_update. Use ask or approval cards when user input is needed.`;
}

export function purchaseWakePrompt(purchaseId: string, status: string): string {
  return `Purchase ${purchaseId} is ${status}. Use purchase_status to continue.`;
}

export function mediaVideoWakePrompt(jobId: string, completed: boolean): string {
  return completed
    ? `Video job ${jobId} finished and is attached to the chat.`
    : `Video job ${jobId} failed. Do not resubmit unless the user asks.`;
}

export function cloudAgentWakePrompt(agentId: string, status: string): string {
  return `Cloud agent ${agentId} is ${status}. Use cloud_agent_status to inspect its result.`;
}

/** Appended to a cloud agent's task when the bot asks it to open a pull request. */
export const CLOUD_AGENT_OPEN_PR = "When you finish, open a pull request with your changes.";

export function phoneCallWakePrompt(callId: string, toLabel: string, reason: string): string {
  return `Your phone call ${callId} to ${toLabel} ended (${reason}). Read it with read_phone_call, then tell the user the outcome and any next steps.`;
}

export function meetingRecapPrompt(meetingId: string): string {
  return `Meeting ${meetingId} ended. Read all of its transcript with read_meeting_transcript, passing next_offset as offset until it is null. Then write a short recap for the user in the language spoken in the meeting and without the meeting ID: the decisions, and the next steps with who owns each. Include only what was said, with dates as spoken, and say so when there were no decisions or next steps.`;
}
