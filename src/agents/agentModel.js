/** The implicit default follows the first configured LLM in settings order. */
export function agentDefaultProfile(agent, profiles) {
  return agent?.llmProfileId
    ? profiles.find((profile) => profile.id === agent.llmProfileId)
    : profiles.find((profile) => profile.configured);
}

export function agentReasoningEffort(agent, profileId, profiles) {
  return agent?.reasoningEffort && profileId && agentDefaultProfile(agent, profiles)?.id === profileId
    ? agent.reasoningEffort
    : null;
}
