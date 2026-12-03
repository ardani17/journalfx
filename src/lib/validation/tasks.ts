import { z } from "zod";

export const taskDateSchema = z.iso.date().refine((date) => !date.startsWith("0000"), "Tanggal tidak valid");
const optionalText = z.string().trim().max(2000).nullish().transform((text) => text || null);
const activityKindSchema = z.enum(["GENERAL", "TRADING"]);
export const activityTypeIdSchema = z.string().min(1).max(120);
export const renameActivityTypeSchema = z.object({
  name: z.string().trim().min(1, "Isi nama jenis kegiatan").max(60),
});
export const createActivityTypeSchema = renameActivityTypeSchema.extend({
  kind: activityKindSchema,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});

const planFields = z.object({
  plan: z.string().trim().min(1, "Isi rencana kegiatan").max(2000),
  typeId: activityTypeIdSchema.nullish(),
  kind: activityKindSchema.optional(),
  strategyId: z.string().min(1).max(100).nullish(),
  entryConditions: optionalText.optional(),
  priority: z.enum(["HIGH", "MEDIUM", "LOW"]).optional(),
  isTwoMinute: z.boolean().optional(),
  habitStacking: optionalText.optional(),
});

export const createActivitySchema = planFields.extend({
  requestId: z.uuid(),
  date: taskDateSchema,
});

export const updateActivitySchema = z.discriminatedUnion("section", [
  planFields.extend({ section: z.literal("plan"), date: taskDateSchema.optional() }),
  z.object({
    section: z.literal("realization"),
    status: z.enum(["PENDING", "COMPLETED", "NOT_COMPLETED"]),
    actualNotes: optionalText,
  }),
  z.object({
    section: z.literal("completion"),
    completed: z.boolean(),
  }),
]);

export const taskReflectionSchema = z.object({
  date: taskDateSchema,
  reflection: optionalText,
});

export const taskIdentitySchema = z.object({ identity: z.string().max(240) });
export const reflectionActivitySchema = z.object({
  date: taskDateSchema,
  requestId: z.uuid(),
  reflection: z.string().trim().min(1).max(2000),
});

export type CreateActivity = z.infer<typeof createActivitySchema>;
export type UpdateActivity = z.infer<typeof updateActivitySchema>;
export type TaskReflection = z.infer<typeof taskReflectionSchema>;
export type ReflectionActivity = z.infer<typeof reflectionActivitySchema>;
