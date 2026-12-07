import { requestJson } from './http';
import type { CanvasDocument, CanvasPoint } from '@/schema/canvas';

export type RecipeParamType = 'string' | 'number' | 'boolean';

export interface RecipeParamSpec {
  name: string;
  label?: string;
  type: RecipeParamType;
  default?: string | number | boolean | null;
  description?: string;
}

export interface CanvasRecipeOp {
  op: 'add_text' | 'add_surface' | 'set_draft' | 'connect';
  [key: string]: unknown;
}

export interface CanvasRecipe {
  schema_version: number;
  id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  source_project_id?: string | null;
  node_count: number;
  connection_count: number;
  stripped_count: number;
  stripped_titles?: string[];
  params: RecipeParamSpec[];
  ops: CanvasRecipeOp[];
}

export interface RecipeReplacementInput {
  find: string;
  param: string;
}

export interface CaptureRecipeInput {
  project_id: string;
  node_ids: string[];
  name: string;
  description?: string;
  params?: RecipeParamSpec[];
  replacements?: RecipeReplacementInput[];
}

export interface ApplyRecipeResult {
  project_id: string;
  revision: number;
  recipe_id: string;
  node_ids: string[];
  connection_ids: string[];
  aliases: Record<string, string>;
  document: CanvasDocument;
}

const base = '/api/library/recipes';
const path = (id: string) => base + '/' + encodeURIComponent(id);
const json = { 'Content-Type': 'application/json' };

export const listRecipes = () =>
  requestJson<{ items: CanvasRecipe[] }>(base, '读取配方');

export const getRecipe = (id: string) =>
  requestJson<CanvasRecipe>(path(id), '读取配方详情');

export const captureRecipe = (input: CaptureRecipeInput) =>
  requestJson<CanvasRecipe>(base + '/capture', '捕获为配方', {
    method: 'POST',
    headers: json,
    body: JSON.stringify(input),
  });

export const updateRecipe = (
  id: string,
  patch: Partial<Pick<CanvasRecipe, 'name' | 'description' | 'params' | 'ops'>>,
) =>
  requestJson<CanvasRecipe>(path(id), '更新配方', {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify(patch),
  });

export const deleteRecipe = (id: string) =>
  requestJson<{ deleted: string; trash_id: string }>(path(id), '删除配方', {
    method: 'DELETE',
    headers: json,
  });

export function applyRecipe(
  projectId: string,
  recipeId: string,
  paramValues: Record<string, string | number | boolean>,
  options?: { center?: CanvasPoint; expectedRevision?: number },
) {
  return requestJson<ApplyRecipeResult>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/recipes/${encodeURIComponent(recipeId)}/apply`,
    '应用配方到画布',
    {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        param_values: paramValues,
        ...(options?.center ? { center: options.center } : {}),
        ...(options?.expectedRevision !== undefined ? { expected_revision: options.expectedRevision } : {}),
      }),
    },
  );
}
