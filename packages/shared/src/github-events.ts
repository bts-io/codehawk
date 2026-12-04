import { z } from "zod";

const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const UserSchema = z.looseObject({ login: optional(z.string()), type: optional(z.string()) });
const RepositorySchema = z.looseObject({ full_name: optional(z.string()) });
const RefSchema = z.looseObject({ sha: optional(z.string()), ref: optional(z.string()), repo: optional(RepositorySchema) });
const PullSchema = z.looseObject({
  number: optional(z.number()), head: optional(RefSchema), base: optional(RefSchema),
  title: optional(z.string()), body: optional(z.string()), state: optional(z.string()),
  draft: optional(z.boolean()), user: optional(UserSchema),
});
const CommentSchema = z.looseObject({
  id: optional(z.number()), body: optional(z.string()), user: optional(UserSchema),
  in_reply_to_id: optional(z.number()), path: optional(z.string()), line: optional(z.number()),
  commit_id: optional(z.string()), diff_hunk: optional(z.string()), html_url: optional(z.string()),
  author_association: optional(z.string()), created_at: optional(z.string()),
});
const EventSchema = z.looseObject({
  action: optional(z.string()), pull_request: optional(PullSchema), comment: optional(CommentSchema),
  issue: optional(z.looseObject({ number: optional(z.number()), pull_request: optional(z.looseObject({ url: optional(z.string()) })) })),
}).catch({});

export const PullRequestEventSchema = EventSchema;
export const CommentEventSchema = EventSchema;
