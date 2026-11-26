// The one place the LLM model id is resolved. The provider is chosen from it at
// startup and every request sends it too (the request's model wins), so they must
// never disagree.
export function llmModel(): string {
  return process.env.LLM_MODEL ?? "claude-haiku-5-5";
}
