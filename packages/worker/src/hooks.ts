export type RepositoriesAdded = {
  reason: "installation_created" | "repositories_added";
  installationId: number;
};
export type SetupEnqueueResult = { duplicate: boolean; queued: number; skipped: Record<string, number> };
export const hooks: { onRepositoriesAdded: (env: Env, event: RepositoriesAdded, metadata: { delivery: string }) => Promise<SetupEnqueueResult | void> } = {
  onRepositoriesAdded: async (env, event, { delivery }) => env.SETUP_QUEUE.get(env.SETUP_QUEUE.idFromName("global")).enqueue({
    delivery, installationId: event.installationId, now: Math.floor(Date.now() / 1000),
  }),
};
