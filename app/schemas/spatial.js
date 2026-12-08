import z from "zod";

const updateSpatialConfigSchema = z
  .object({
    spatial_buffer_meters: z.number().positive().max(50000).optional(),
    spatial_min_overlap_percentage: z.number().min(0).max(100).optional(),
    spatial_min_points: z.number().int().min(2).max(1000).optional(),
    spatial_min_shared_distance_meters: z.number().min(0).max(1000000).optional(),
    spatial_cae_require_match: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Debe proporcionar al menos un parámetro espacial para actualizar",
  });

const recalculateSpatialSchema = z
  .object({
    recalculate_cae: z.boolean().optional().default(true),
  })
  .optional()
  .default({ recalculate_cae: true });

function validateUpdateSpatialConfig(data) {
  return updateSpatialConfigSchema.safeParse(data);
}

function validateRecalculateSpatial(data) {
  return recalculateSpatialSchema.safeParse(data ?? {});
}

export const SpatialSchema = {
  updateSpatialConfigSchema,
  recalculateSpatialSchema,
  validateUpdateSpatialConfig,
  validateRecalculateSpatial,
};
