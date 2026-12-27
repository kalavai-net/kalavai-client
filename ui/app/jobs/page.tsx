'use client';

import { useEffect, useLayoutEffect, useState, useRef, createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { useAuthStore, useConnectionStore } from '@/stores';
import { AppLayout } from '@/components/AppLayout';
import { LoginForm } from '@/components/LoginForm';
import { Pagination } from '@/components/Pagination';
import kalavaiApi from '@/utils/api';
import { getCachedTemplates, setCachedTemplates, updateCachedTemplateCategory } from '@/utils/templateCache';
import {
  getCachedJobEndpoints,
  setCachedJobEndpoints,
  type CachedJobEndpoint,
} from '@/utils/jobEndpointsCache';
import { Loader2, ExternalLink, Trash2, Plus, X, RefreshCw, ChevronLeft, ChevronRight, ChevronDown, AlertTriangle, CheckCircle, Check, Copy, Info, Filter, Boxes, Link2, FileSearch, Search, Pause, Play, Pencil } from 'lucide-react';

interface Job {
  job_id: string;
  name: string;
  owner: string;
  status: string;
  suspended?: boolean;
  workers: string;
  host_nodes: string;
  endpoint: Record<string, { port: number | null; address: string; link: string } | string>;
  spec?: Record<string, unknown>;
  conditions?: Record<string, unknown>;
  labels?: Record<string, string>;
  template?: string;
}

interface Template { name: string; category?: string; }

interface AdditionalProps {
  kind: 'scalar' | 'array';
  itemType?: string | string[];
  options?: string[];
}

interface TemplateParam {
  name: string; type: string | string[]; default: unknown;
  description: string; required: boolean; options?: string[];
  itemType?: string | string[]; // For arrays - the type of items in the array
  properties?: Record<string, TemplateParam>; // For objects - nested properties
  additionalProperties?: boolean | AdditionalProps; // Free-form extra keys; object form describes the value schema
}

// Normalise an `additionalProperties` schema into a structured descriptor.
// `true` (or a non-array schema) means scalar string values; an array schema
// means each extra key maps to a list of values (e.g. nodeSelectors).
function parseAdditionalProps(ap: unknown): AdditionalProps | undefined {
  if (ap === true) return { kind: 'scalar' };
  if (!ap || typeof ap !== 'object' || Array.isArray(ap)) return undefined;
  const schema = ap as { type?: string | string[]; items?: any; enum?: unknown[] };
  if (hasType(schema.type as string | string[] || 'string', 'array')) {
    const itemSchema = (schema.items as any) || { type: 'string' };
    const itemType = itemSchema.enum ? 'enum' : getPrimaryType(itemSchema.type || 'string');
    return { kind: 'array', itemType, options: itemSchema.enum as string[] | undefined };
  }
  return { kind: 'scalar' };
}

function getAdditionalKind(ap: TemplateParam['additionalProperties']): 'scalar' | 'array' | null {
  if (!ap) return null;
  if (ap === true) return 'scalar';
  return ap.kind;
}

interface TemplateData {
  values: Record<string, unknown>;
  schema: {
    properties?: Record<string, {
      type: string | string[];
      description?: string;
      default?: unknown;
      enum?: unknown[];
      properties?: Record<string, any>;
      additionalProperties?: boolean | Record<string, any>;
      items?: any;
      required?: string[];
    }>;
    required?: string[] 
  };
  metadata: { name?: string; description?: string; icon?: string; sources?: string[]; version?: string; annotations?: Record<string, string>; category?: string };
}

// Helm charts expose grouping via the `category` Chart.yaml annotation
// (sometimes under annotations). Normalise all shapes to one string.
function getTemplateCategory(metadata: TemplateData['metadata'] | undefined): string {
  if (!metadata) return 'Other';
  if (metadata.category && String(metadata.category).trim() !== '') return String(metadata.category).trim();
  const annotations = metadata.annotations || {};
  for (const key of ['category', 'kalavai/category', 'kalavai-category']) {
    const v = annotations[key];
    if (v && String(v).trim() !== '') return String(v).trim();
  }
  return 'Other';
}

function parseEndpointUrl(ep: { port: number | null; address: string; link: string } | string): string {
  if (typeof ep === 'string') return ep;
  return ep.link;
}

// Helper function to get the primary type from a union type (e.g., ["integer", null] -> "integer")
function getPrimaryType(type: string | string[]): string {
  if (Array.isArray(type)) {
    // Return the first non-null type
    return type.find(t => t !== null) || type[0];
  }
  return type;
}

// Helper function to check if a type includes a specific type in a union
function hasType(type: string | string[], targetType: string): boolean {
  if (Array.isArray(type)) {
    return type.includes(targetType);
  }
  return type === targetType;
}

// Helper function to check if a type is nullable (includes null in union)
function isNullable(type: string | string[]): boolean {
  if (Array.isArray(type)) {
    return type.includes('null');
  }
  return false;
}

// Helper function to cast a value to the appropriate type based on schema type
function castValue(value: unknown, type: string | string[]): unknown {
  const primaryType = getPrimaryType(type);
  
  // Handle empty/null values - if type is nullable, return null, otherwise return undefined
  if (value === '' || value === null || value === undefined) {
    if (isNullable(type)) {
      return null;
    }
    return undefined;
  }
  
  // Cast based on primary type
  switch (primaryType) {
    case 'integer':
    case 'number':
      return Number(value);
    case 'boolean':
      return Boolean(value);
    case 'string':
    default:
      return String(value);
  }
}

// Returns true when a required field has no usable value.
// false is valid for booleans, 0 is valid for numbers — only undefined/null/''/[] count as empty.
function isEmptyValue(value: unknown, param: TemplateParam): boolean {
  if (hasType(param.type, 'boolean')) {
    return value === undefined || value === null;
  }
  if (hasType(param.type, 'array')) {
    return !Array.isArray(value) || value.length === 0;
  }
  if (hasType(param.type, 'object')) {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return true;
    // Structured objects delegate emptiness to their nested required fields
    if (param.properties && Object.keys(param.properties).length > 0) return false;
    if (param.additionalProperties) return false; // free-form: user manages keys
    return Object.keys(value as Record<string, unknown>).length === 0;
  }
  if (hasType(param.type, 'integer') || hasType(param.type, 'number')) {
    return value === undefined || value === null || value === '' || Number.isNaN(Number(value));
  }
  // string, enum and anything else: nullable strings accept empty string (sent as null)
  if (isNullable(param.type)) {
    return value === undefined;
  }
  return value === undefined || value === null || String(value).trim() === '';
}

// Recursively collect dotted paths (e.g. "args.model") of required params with no value.
function getMissingRequired(
  params: Record<string, TemplateParam>,
  values: Record<string, unknown> | undefined | null,
  prefix = ''
): string[] {
  const missing: string[] = [];
  const safeValues = (values as Record<string, unknown>) || {};
  Object.values(params).forEach(p => {
    const v = safeValues[p.name];
    if (hasType(p.type, 'object') && p.properties) {
      const nested = getMissingRequired(p.properties, (v as Record<string, unknown>) || {}, `${prefix}${p.name}.`);
      missing.push(...nested);
      // Required free-form object (no nested required) with no value counts as missing itself
      if (p.required && nested.length === 0 && (v === undefined || v === null)) {
        missing.push(`${prefix}${p.name}`);
      }
      return;
    }
    if (p.required && isEmptyValue(v, p)) {
      missing.push(`${prefix}${p.name}`);
    }
  });
  return missing;
}

// Count missing required fields inside a (possibly nested) object param, for badges.
function countMissingInObject(param: TemplateParam, value: unknown): number {
  if (!param.properties) {
    return param.required && isEmptyValue(value, param) ? 1 : 0;
  }
  return getMissingRequired(param.properties, (value as Record<string, unknown>) || {}).length;
}

// Helper function to recursively cast all form values based on their schema types
function castFormValues(values: Record<string, unknown>, params: Record<string, TemplateParam>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  
  Object.entries(params).forEach(([name, param]) => {
    const value = values[name];
    
    if (hasType(param.type, 'object') && (param.properties || param.additionalProperties) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      // Recursively cast nested object properties, preserving extra free-form keys
      const casted = param.properties ? castFormValues(value as Record<string, unknown>, param.properties) : {};
      if (param.additionalProperties) {
        const defined = new Set(Object.keys(param.properties || {}));
        const kind = getAdditionalKind(param.additionalProperties);
        const ap = param.additionalProperties === true ? undefined : param.additionalProperties as AdditionalProps;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (defined.has(k)) continue;
          if (kind === 'array') {
            const arr = Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]);
            casted[k] = arr.map(item => castValue(item, ap?.itemType || 'string'));
          } else {
            casted[k] = typeof v === 'string' ? v : v;
          }
        }
      }
      result[name] = casted;
    } else if (hasType(param.type, 'array') && Array.isArray(value)) {
      // Cast array items based on itemType
      if (param.itemType) {
        result[name] = value.map(item => castValue(item, param.itemType || ''));
      } else {
        result[name] = value;
      }
    } else {
      // Cast basic types
      result[name] = castValue(value, param.type);
    }
  });
  
  return result;
}

// Helper function to process object properties recursively
function processObjectProperties(
  properties: Record<string, any>, 
  values: Record<string, any> = {}, 
  requiredFields: string[] = [],
  depth: number = 0
): Record<string, TemplateParam> {
  const indent = '  '.repeat(depth);
  console.log(`${indent}[processObjectProperties] depth=${depth}, properties:`, Object.keys(properties));
  console.log(`${indent}[processObjectProperties] values:`, values);
  console.log(`${indent}[processObjectProperties] requiredFields:`, requiredFields);
  
  const result: Record<string, TemplateParam> = {};
  
  Object.entries(properties).forEach(([name, schema]: [string, any]) => {
    const value = values && Object.prototype.hasOwnProperty.call(values, name) ? values[name] : schema.default;
    const isRequired = requiredFields.includes(name);
    
    console.log(`${indent}[processObjectProperties] Processing field: ${name}, type: ${schema.type}, value:`, value);
    
    // Handle nested object types
    if (hasType(schema.type, 'object')) {
      const hasNestedProps = !!schema.properties && typeof schema.properties === 'object';
      const additionalProps = parseAdditionalProps((schema as any).additionalProperties);
      console.log(`${indent}[processObjectProperties] Found nested object: ${name} (additionalProperties=${JSON.stringify(additionalProps)})`);
      const nestedRequired = (schema as any).required || [];
      const nestedParams = hasNestedProps
        ? processObjectProperties(schema.properties, value as any, nestedRequired, depth + 1)
        : {};

      result[name] = {
        name,
        default: value,
        type: 'object',
        description: schema.description || '',
        required: isRequired,
        properties: nestedParams,
        additionalProperties: additionalProps,
      };
      console.log(`${indent}[processObjectProperties] Added nested object ${name} with ${Object.keys(nestedParams).length} properties`);
      return;
    }
    
    // Handle array types
    if (hasType(schema.type, 'array') && schema.items) {
      const itemSchema = schema.items as any;
      const itemType = itemSchema.enum ? 'enum' : getPrimaryType(itemSchema.type);
      
      result[name] = {
        name,
        default: value,
        type: 'array',
        description: schema.description || '',
        required: isRequired,
        itemType,
        options: itemSchema.enum as string[] | undefined,
      };
      console.log(`${indent}[processObjectProperties] Added array: ${name}`);
      return;
    }
    
    // Handle basic types
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      console.log(`${indent}[processObjectProperties] Skipping object without schema: ${name}`);
      return;
    }
    
  // Preserve union types (e.g. ["string", "null"]) so nullable info survives;
  // fall back to primary-type/enum shorthand for plain schemas.
  const preservedType = Array.isArray(schema.type)
    ? schema.type
    : (schema.enum ? 'enum' : getPrimaryType(schema.type));
  result[name] = {
    name,
    default: value,
    type: preservedType,
    description: schema.description || '',
    required: isRequired,
    options: schema.enum as string[] | undefined,
  };
    console.log(`${indent}[processObjectProperties] Added basic type: ${name} (${result[name].type})`);
  });
  
  console.log(`${indent}[processObjectProperties] Returning result with ${Object.keys(result).length} properties:`, Object.keys(result));
  return result;
}

function buildParams(data: TemplateData): Record<string, TemplateParam> {
  console.log('[buildParams] Input data:', JSON.stringify(data, null, 2));
  console.log('[buildParams] data.values keys:', Object.keys(data.values || {}));
  console.log('[buildParams] data.schema:', data.schema);
  console.log('[buildParams] data.schema.properties keys:', Object.keys(data.schema?.properties || {}));
  console.log('[buildParams] data.schema.required:', data.schema?.required);
  
  // Check what fields have schemas vs values
  const valueKeys = Object.keys(data.values || {});
  const schemaKeys = Object.keys(data.schema?.properties || {});
  console.log('[buildParams] Fields with values but no schema:', valueKeys.filter(k => !schemaKeys.includes(k)));
  console.log('[buildParams] Fields with schema but no values:', schemaKeys.filter(k => !valueKeys.includes(k)));
  
  const params: Record<string, TemplateParam> = {};
  const required = data.schema?.required || [];
  const schemaProps = data.schema?.properties || {};
  const valuesRecord = (data.values || {}) as Record<string, unknown>;

  Object.entries(schemaProps).forEach(([name, schema]: [string, any]) => {
    const value = Object.prototype.hasOwnProperty.call(valuesRecord, name) ? valuesRecord[name] : schema.default;
    
    console.log(`[buildParams] Processing top-level field: ${name}, type: ${schema.type}, value:`, value);
    
    // Handle object types
    if (hasType(schema.type, 'object')) {
      const hasNestedProps = !!schema.properties && typeof schema.properties === 'object';
      const additionalProps = parseAdditionalProps((schema as any).additionalProperties);
      console.log(`[buildParams] Found top-level object: ${name} (additionalProperties=${JSON.stringify(additionalProps)})`);
      const nestedRequired = (schema as any).required || [];
      const nestedParams = hasNestedProps
        ? processObjectProperties(schema.properties, value as any, nestedRequired, 1)
        : {};

      params[name] = {
        name,
        default: value,
        type: 'object',
        description: schema.description || '',
        required: required.includes(name),
        properties: nestedParams,
        additionalProperties: additionalProps,
      };
      console.log(`[buildParams] Added top-level object ${name} with ${Object.keys(nestedParams).length} properties`);
      return;
    }
    
    // Handle array types
    if (hasType(schema.type, 'array') && schema.items) {
      const itemSchema = schema.items as any;
      const itemType = itemSchema.enum ? 'enum' : getPrimaryType(itemSchema.type);
      
      params[name] = {
        name,
        default: value,
        type: 'array',
        description: schema.description || '',
        required: required.includes(name),
        itemType,
        options: itemSchema.enum as string[] | undefined,
      };
      console.log(`[buildParams] Added top-level array: ${name}`);
      return;
    }
    
    // Handle basic types (existing logic)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      console.log(`[buildParams] Skipping object without schema: ${name}`);
      return;
    }
    
    params[name] = {
      name,
      default: value,
      type: Array.isArray(schema.type)
        ? schema.type
        : (schema.enum ? 'enum' : getPrimaryType(schema.type)),
      description: schema.description || '',
      required: required.includes(name),
      options: schema.enum as string[] | undefined,
    };
    console.log(`[buildParams] Added basic type: ${name} (${params[name].type})`);
  });

  console.log(`[buildParams] Final result:`, params);
  console.log(`[buildParams] Final result keys:`, Object.keys(params));
  console.log(`[buildParams] Object fields:`, Object.entries(params).filter(([_, p]) => p.type === 'object').map(([name, p]) => `${name} (${Object.keys(p.properties || {}).length} properties)`));
  
  return params;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeValueObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base };
  Object.entries(overrides).forEach(([key, value]) => {
    const baseValue = result[key];
    result[key] = isRecord(baseValue) && isRecord(value)
      ? mergeValueObjects(baseValue, value)
      : value;
  });
  return result;
}

function getSchemaDefaultValues(schema: TemplateData['schema'] | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  Object.entries(schema?.properties || {}).forEach(([name, property]) => {
    if (hasType(property.type, 'object')) {
      if (property.default === null) {
        result[name] = null;
        return;
      }
      const ownDefault = isRecord(property.default) ? property.default : {};
      const value = mergeValueObjects(getSchemaDefaultValues(property), ownDefault);
      if (property.default !== undefined || Object.keys(value).length > 0) result[name] = value;
      return;
    }
    if (property.default !== undefined) result[name] = property.default;
  });
  return result;
}

function getJobTemplateName(job: Job): string | undefined {
  const spec = job.spec || {};
  const template = isRecord(spec.template) ? spec.template : {};
  const chart = typeof template.chart === 'string' && template.chart.trim()
    ? template.chart.trim()
    : job.template?.trim();
  if (!chart) return undefined;
  if (chart.includes('/')) return chart;
  const repo = [template.repo, template.repository, template.template_repo, spec.template_repo, spec.templateRepo]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return repo ? `${repo.trim()}/${chart}` : chart;
}

function getJobTemplateValues(job: Job): Record<string, unknown> {
  const spec = job.spec || {};
  const template = isRecord(spec.template) ? spec.template : {};
  const candidates: unknown[] = [
    template.values,
    template.values_dict,
    template.template_values,
    template.templateValues,
    spec.template_values,
    spec.templateValues,
    spec.values,
  ];
  const values = candidates.find((candidate): candidate is Record<string, unknown> => isRecord(candidate));
  return values ? { ...values } : {};
}

function getJobTemplateVersion(job: Job): string | undefined {
  const spec = job.spec || {};
  const template = isRecord(spec.template) ? spec.template : {};
  const version = template.version ?? template.chart_version ?? spec.template_version ?? spec.templateVersion;
  return typeof version === 'string' || typeof version === 'number' ? String(version) : undefined;
}

function getParamsValues(params: Record<string, TemplateParam>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  Object.entries(params).forEach(([name, param]) => {
    if (hasType(param.type, 'object')) {
      if (param.default === null) {
        result[name] = null;
        return;
      }
      const value: Record<string, unknown> = isRecord(param.default) ? { ...param.default } : {};
      const nestedValues = getParamsValues(param.properties || {});
      Object.entries(nestedValues).forEach(([key, nestedValue]) => {
        if (nestedValue !== undefined || Object.prototype.hasOwnProperty.call(value, key)) value[key] = nestedValue;
      });
      if (param.default !== undefined || Object.keys(value).length > 0 || param.required) result[name] = value;
      return;
    }
    result[name] = param.default;
  });
  return result;
}

// System-wide parameters live in the parent chart every template depends on.
// Panel 2 loads this schema so users can override base values (e.g. resources,
// replicas, scheduling) without per-template hardcoded fields.
// Configurable at deploy time via NEXT_PUBLIC_BASE_TEMPLATE_NAME.
const BASE_TEMPLATE_NAME =
  process.env.NEXT_PUBLIC_BASE_TEMPLATE_NAME || 'kalavai-templates/kalavai-base';

function buildResourcesParams(_data: TemplateData): Record<string, TemplateParam> {
  return {};
}

// ── Single-open accordion plumbing for template object blocks ──
// Each sibling level gets its own group so opening one block closes the
// others at the same level, without collapsing parents/children.
const ObjectAccordionContext = createContext<{
  openId: string | null;
  setOpenId: (id: string | null) => void;
} | null>(null);

function SingleOpenGroup({
  children,
  defaultOpenId = null,
}: {
  children: ReactNode;
  defaultOpenId?: string | null;
}) {
  const [openId, setOpenId] = useState<string | null>(defaultOpenId);
  // Keep the default in sync when the template (hence the default) changes.
  useEffect(() => {
    setOpenId(defaultOpenId);
  }, [defaultOpenId]);
  return (
    <ObjectAccordionContext.Provider value={{ openId, setOpenId }}>
      {children}
    </ObjectAccordionContext.Provider>
  );
}

// Readable description block: icon + relaxed leading inside a soft callout,
// so long Helm descriptions don't blend into labels/inputs.
function ParamDescription({ text, className = '' }: { text: string; className?: string }) {
  return (
    <div className={`flex items-start gap-2 rounded-md border border-border/60 bg-muted/60 px-3 py-2 ${className}`}>
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <p className="text-[13px] leading-relaxed text-foreground/80">{text}</p>
    </div>
  );
}

function getJobCategory(job: Job): string {
  // Primary: top-level `labels` dict from the watcher overview payload.
  // Fallback: labels nested under metadata (older/different watcher shapes).
  const top = (job.labels as Record<string, unknown> | undefined)?.['kalavai.job.category'];
  const nested = ((job as unknown as { metadata?: { labels?: Record<string, unknown> } }).metadata?.labels)?.['kalavai.job.category'];
  const raw = top ?? nested;
  const v = typeof raw === 'string' ? raw.trim() : '';
  return v === '' ? 'Other' : v;
}

function categoryBadge(category: string) {
  return (
    <span className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 px-2.5 text-[10px] font-bold uppercase leading-none tracking-wide text-primary ring-1 ring-inset ring-primary/20" title={`Category: ${category}`}>
      {category}
    </span>
  );
}

function getStatusMeta(status: string, suspended?: boolean): { label: string; dot: string; pill: string } {
  if (suspended || status === 'suspended' || status === 'Suspended') {
    return { label: 'Suspended', dot: 'bg-gray-500', pill: 'bg-gray-500/10 text-gray-600 dark:text-gray-300 ring-gray-500/20' };
  }
  const s = (status || '').toLowerCase();
  if (s === 'running') return { label: status, dot: 'bg-emerald-500', pill: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/20' };
  if (s === 'pending' || s === 'waiting' || s === 'containercreating') return { label: status, dot: 'bg-amber-500', pill: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-amber-500/20' };
  if (s === 'error' || s === 'failed' || s === 'crashloopbackoff' || s === 'imagepullbackoff') return { label: status, dot: 'bg-red-500', pill: 'bg-red-500/10 text-red-700 dark:text-red-300 ring-red-500/20' };
  return { label: status || '—', dot: 'bg-slate-400', pill: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 ring-slate-500/20' };
}

function statusBadge(status: string, suspended?: boolean) {
  const meta = getStatusMeta(status, suspended);
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${meta.pill}`}>
      <span className={`relative flex h-1.5 w-1.5`}>
        <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${meta.dot}`} />
        <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${meta.dot}`} />
      </span>
      {meta.label}
    </span>
  );
}

function ParamField({ param, value, onChange, invalid }: { param: TemplateParam; value: unknown; onChange: (v: unknown) => void; invalid?: boolean }) {
  const base = `w-full px-3 py-2 border rounded-md text-sm bg-background ${invalid ? 'border-red-500 ring-1 ring-red-500' : 'border-border'}`;
  
  // Handle array types
  if (hasType(param.type, 'array')) {
    const arrayValue = Array.isArray(value) ? value : [];
    const stringValue = arrayValue.length > 0 ? String(arrayValue[0]) : '';
    
    if (hasType(param.itemType || '', 'enum') && param.options) {
      return (
        <div className="space-y-2">
          <select 
            className={base} 
            value={stringValue} 
            onChange={e => {
              const newValue = e.target.value ? [castValue(e.target.value, param.itemType || '')] : [];
              onChange(newValue);
            }}
          >
            <option value="">Select value...</option>
            {param.options.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
          <p className="text-xs text-muted-foreground">Array type - first item shown, empty array = null</p>
        </div>
      );
    }
    
    if (hasType(param.itemType || '', 'integer') || hasType(param.itemType || '', 'number')) {
      return (
        <div className="space-y-2">
          <input 
            type="number" 
            className={base} 
            value={stringValue}
            onChange={e => {
              const numValue = castValue(e.target.value, param.itemType || '');
              onChange(numValue === '' ? [] : [numValue]);
            }} 
          />
          <p className="text-xs text-muted-foreground">Array type - first item shown, empty array = null</p>
        </div>
      );
    }
    
    if (hasType(param.itemType || '', 'boolean')) {
      return (
        <div className="space-y-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input 
              type="checkbox" 
              checked={arrayValue.length > 0 ? Boolean(arrayValue[0]) : false} 
              onChange={e => onChange([castValue(e.target.checked, param.itemType || '')])} 
              className="w-4 h-4" 
            />
            <span className="text-sm">{arrayValue.length > 0 ? String(arrayValue[0]) : 'false'}</span>
          </label>
          <p className="text-xs text-muted-foreground">Array type - first item shown, empty array = null</p>
        </div>
      );
    }
    
    return (
      <div className="space-y-2">
        <input 
          type="text" 
          className={base} 
          value={stringValue} 
          onChange={e => onChange(e.target.value ? [castValue(e.target.value, param.itemType || '')] : [])} 
        />
        <p className="text-xs text-muted-foreground">Array type - first item shown, empty array = null</p>
      </div>
    );
  }
  
  // Existing logic for basic types
  if (hasType(param.type, 'enum') && param.options) {
    return <select className={base} value={String(value ?? param.default ?? '')} onChange={e => onChange(castValue(e.target.value, param.type))}>
      {param.options.map(o => <option key={o} value={o}>{o}</option>)}
    </select>;
  }
  if (hasType(param.type, 'integer') || hasType(param.type, 'number')) {
    return <input type="number" className={base} value={String(value ?? param.default ?? '')}
      onChange={e => onChange(castValue(e.target.value, param.type))} />;
  }
  if (hasType(param.type, 'boolean')) {
    return <label className="flex items-center gap-2 cursor-pointer">
      <input type="checkbox" checked={Boolean(value ?? param.default)} onChange={e => onChange(castValue(e.target.checked, param.type))} className="w-4 h-4" />
      <span className="text-sm">{String(value ?? param.default)}</span>
    </label>;
  }
  // Nullable strings: an explicit null (cleared field) must stay visibly empty
  // instead of falling back to the template default; undefined still shows default.
  if (isNullable(param.type)) {
    return <input type="text" className={base} placeholder="Empty = null"
      value={value === null ? '' : value === undefined ? '' : String(value)}
      onChange={e => onChange(e.target.value === '' ? null : castValue(e.target.value, param.type))} />;
  }
  return <input type="text" className={base} value={String(value ?? param.default ?? '')} onChange={e => onChange(castValue(e.target.value, param.type))} />;
}

// Editor for free-form extra keys on objects with `additionalProperties`.
// Scalar mode: key → single string value. Array mode: key → list of values,
// where each entry renders its own value inputs with add/remove item buttons
// (e.g. nodeSelectors: { "nvidia.com/gpu.product": ["A100", "H100"] }).
function ExtraPropsEditor({
  objectValue, definedKeys, extraEntries, additional, onChange,
}: {
  objectValue: Record<string, unknown>;
  definedKeys: Set<string>;
  extraEntries: [string, unknown][];
  additional: AdditionalProps;
  onChange: (v: Record<string, unknown>) => void;
}) {
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [newVals, setNewVals] = useState<string[]>(['']);
  const [keyError, setKeyError] = useState<string | null>(null);
  const isArray = additional.kind === 'array';
  const itemPlaceholder = 'Value, e.g. A100';

  const addEntry = () => {
    const key = newKey.trim();
    if (!key) { setKeyError('Enter a key name.'); return; }
    if (definedKeys.has(key) || key in objectValue) { setKeyError(`"${key}" already exists.`); return; }
    if (isArray) {
      const vals = newVals.map(v => v.trim()).filter(v => v !== '');
      onChange({ ...objectValue, [key]: vals });
      setNewVals(['']);
    } else {
      onChange({ ...objectValue, [key]: newVal });
      setNewVal('');
    }
    setNewKey(''); setKeyError(null);
  };

  return (
    <div className="rounded-md border border-dashed border-border bg-card px-3 py-3">
      {extraEntries.length > 0 && (
        <ul className="mt-2 space-y-2">
          {extraEntries.map(([k, v]) => {
            const removeKey = () => {
              const next = { ...objectValue };
              delete next[k];
              onChange(next);
            };
            if (isArray) {
              const items = Array.isArray(v) ? (v as unknown[]) : (v === undefined || v === null ? [] : [v]);
              const setItems = (next: unknown[]) => onChange({ ...objectValue, [k]: next });
              return (
                <li key={k} className="rounded-md border border-border/60 px-2 py-2">
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate text-xs font-semibold" title={k}>{k}</code>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{items.length} value{items.length !== 1 ? 's' : ''}</span>
                    <button type="button" onClick={removeKey} className="shrink-0 rounded p-1.5 hover:bg-accent" title={`Remove ${k}`}>
                      <Trash2 className="h-4 w-4 text-red-500" />
                    </button>
                  </div>
                  <div className="mt-1.5 space-y-1.5">
                    {items.map((item, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <input
                          type="text"
                          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
                          value={typeof item === 'string' ? item : String(item ?? '')}
                          onChange={e => {
                            const next = [...items];
                            next[i] = e.target.value;
                            setItems(next);
                          }}
                          placeholder={itemPlaceholder}
                        />
                        <button
                          type="button"
                          onClick={() => setItems(items.filter((_, j) => j !== i))}
                          className="shrink-0 rounded p-1.5 hover:bg-accent"
                          title="Remove value"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-red-500" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => setItems([...items, ''])}
                      className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
                    >
                      <Plus className="h-3.5 w-3.5" /> Add value
                    </button>
                  </div>
                </li>
              );
            }
            return (
              <li key={k} className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate text-xs font-semibold" title={k}>{k}</code>
                <input
                  type="text"
                  className="min-w-0 flex-[2] rounded-md border border-border bg-background px-2 py-1.5 text-sm"
                  value={typeof v === 'string' ? v : String(v ?? '')}
                  onChange={e => onChange({ ...objectValue, [k]: e.target.value })}
                  placeholder="value"
                />
                <button
                  type="button"
                  onClick={removeKey}
                  className="shrink-0 rounded p-1.5 hover:bg-accent"
                  title={`Remove ${k}`}
                >
                  <Trash2 className="h-4 w-4 text-red-500" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
          value={newKey}
          onChange={e => { setNewKey(e.target.value); setKeyError(null); }}
          placeholder="Key, e.g. nvidia.com/gpu.product"
        />
        {isArray ? (
          <div className="flex min-w-0 flex-[2] flex-col gap-1.5">
            {newVals.map((nv, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  type="text"
                  className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
                  value={nv}
                  onChange={e => setNewVals(prev => prev.map((p, j) => j === i ? e.target.value : p))}
                  placeholder={i === 0 ? itemPlaceholder : 'Another value (optional)'}
                />
                {newVals.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setNewVals(prev => prev.filter((_, j) => j !== i))}
                    className="shrink-0 rounded p-1.5 hover:bg-accent"
                    title="Remove value"
                  >
                    <Trash2 className="h-3.5 w-3.5 text-red-500" />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setNewVals(prev => [...prev, ''])}
              className="flex w-fit items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
            >
              <Plus className="h-3.5 w-3.5" /> Add value
            </button>
          </div>
        ) : (
          <input
            type="text"
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
            value={newVal}
            onChange={e => setNewVal(e.target.value)}
            placeholder="Value, e.g. 0.0.0.0"
          />
        )}
        <button
          type="button"
          onClick={addEntry}
          className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          <Plus className="h-4 w-4" /> Add
        </button>
      </div>
      {keyError && <p className="mt-1 text-xs font-medium text-red-600">{keyError}</p>}
    </div>
  );
}

function ObjectParamField({ param, value, onChange }: { param: TemplateParam; value: unknown; onChange: (v: unknown) => void }) {
  const objectValue = (value as Record<string, unknown>) || {};
  const definedKeys = new Set(Object.keys(param.properties || {}));
  const extraEntries = param.additionalProperties
    ? Object.entries(objectValue).filter(([k]) => !definedKeys.has(k))
    : [];

  const missing: string[] = param.properties ? getMissingRequired(param.properties, objectValue) : [];
  const group = useContext(ObjectAccordionContext);
  const [localOpen, setLocalOpen] = useState(missing.length > 0);
  const expanded = group ? group.openId === param.name : localOpen;
  const toggle = () => {
    if (group) {
      group.setOpenId(expanded ? null : param.name);
    } else {
      setLocalOpen(v => !v);
    }
  };
  // If this block becomes invalid while every sibling is closed, claim the
  // open slot so the missing fields don't stay hidden. The group's
  // defaultOpenId already handles the initial "first invalid wins" case.
  const missingCount = missing.length;
  useEffect(() => {
    if (missingCount > 0 && group && group.openId === null) {
      group.setOpenId(param.name);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [param.name, missingCount]);

  // Objects that are purely free-form (no schema subproperties) still render
  // as an extra-keys block rather than nothing.
  if (!param.properties || Object.keys(param.properties).length === 0) {
    if (!param.additionalProperties) return null;
  }

  const hasMissing = missing.length > 0;
  const entries = Object.values(param.properties || {});
  const nestedObjects = entries.filter(n => hasType(n.type, 'object'));
  const fieldCount = entries.length + (param.additionalProperties ? extraEntries.length : 0);
  const defaultNestedOpen =
    nestedObjects.find(n => countMissingInObject(n, objectValue[n.name]) > 0)?.name ?? null;

  return (
    <section
      className={`overflow-hidden rounded-lg border bg-card transition-colors ${
        expanded
          ? hasMissing
            ? 'border-red-400 ring-1 ring-red-200 shadow-sm'
            : 'border-primary/40 ring-1 ring-primary/20 shadow-sm'
          : hasMissing
            ? 'border-red-300 hover:border-red-400'
            : 'border-border hover:border-muted-foreground/40'
      }`}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors ${
          expanded ? 'bg-muted/60' : 'hover:bg-muted/50'
        }`}
      >
        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
          expanded ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted text-muted-foreground'
        }`}>
          <Boxes className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <code className="truncate text-sm font-semibold text-foreground">{param.name}</code>
            {param.required && <span className="text-sm font-bold text-red-500">*</span>}
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {fieldCount} field{fieldCount !== 1 ? 's' : ''}
            </span>
            {hasMissing ? (
              <span className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-700">
                {missing.length} required missing
              </span>
            ) : (
              <span className="rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-700">
                complete
              </span>
            )}
          </span>
          {/* Collapsed preview: one-line description so blocks stay scannable */}
          {!expanded && param.description && (
            <span className="mt-0.5 block truncate text-xs leading-relaxed text-muted-foreground">
              {param.description}
            </span>
          )}
        </span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {expanded && (
        <div className="space-y-4 border-t border-border bg-muted/30 px-4 py-4">
          {param.description && <ParamDescription text={param.description} />}
          <SingleOpenGroup defaultOpenId={defaultNestedOpen}>
            {entries.map(nestedParam => {
              const nestedValue = objectValue[nestedParam.name];
              if (hasType(nestedParam.type, 'object')) {
                return (
                  <ObjectParamField
                    key={nestedParam.name}
                    param={nestedParam}
                    value={nestedValue}
                    onChange={v => onChange({ ...objectValue, [nestedParam.name]: v })}
                  />
                );
              }
              const nestedInvalid = nestedParam.required && isEmptyValue(nestedValue, nestedParam);
              return (
                <div key={nestedParam.name} className="rounded-md border border-border/60 bg-card px-3 py-3">
                  <label className="mb-1 block text-sm font-medium">
                    <code className="font-semibold">{nestedParam.name}</code>{' '}
                    {nestedParam.required && <span className="font-bold text-red-500">*</span>}
                  </label>
                  <ParamField
                    param={nestedParam}
                    value={nestedValue}
                    onChange={v => onChange({ ...objectValue, [nestedParam.name]: v })}
                    invalid={nestedInvalid}
                  />
                  {nestedParam.description && (
                    <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{nestedParam.description}</p>
                  )}
                  {nestedInvalid && (
                    <p className="mt-1 text-xs font-medium text-red-600">This field is required</p>
                  )}
                </div>
              );
            })}
          </SingleOpenGroup>
          {param.additionalProperties && (
            <ExtraPropsEditor
              objectValue={objectValue}
              definedKeys={definedKeys}
              extraEntries={extraEntries as [string, unknown][]}
              additional={param.additionalProperties === true ? { kind: 'scalar' } : param.additionalProperties}
              onChange={v => onChange(v)}
            />
          )}
        </div>
      )}
    </section>
  );
}

function ExpandableNodes({ nodes }: { nodes: string }) {
  const [expanded, setExpanded] = useState(false);
  const nodeList = nodes.split('\n').filter(Boolean);

  return (
    <span className="text-xs text-muted-foreground">
      <span className="font-medium text-foreground/60">nodes:</span>{' '}
      <button
        onClick={() => setExpanded(v => !v)}
        className="text-primary hover:underline"
      >
        {expanded ? 'hide' : `${nodeList.length} node${nodeList.length !== 1 ? 's' : ''}`}
      </button>
      {expanded && (
        <span className="block mt-0.5 space-y-0.5">
          {nodeList.map((n, i) => <span key={i} className="block">{n}</span>)}
        </span>
      )}
    </span>
  );
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    // Fallback for non-secure contexts where navigator.clipboard is unavailable
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

// ── Pool endpoints quick reference ──
// Sidebar companion for the Parameters step: sticky so scrolling template
// parameters never moves it. Jobs are collapsed by default — expand one job
// at a time to see only its services, with one-click copy of endpoint URLs.
function PoolEndpointsReference({ onCopy }: { onCopy: (ok: boolean, label: string) => void }) {
  // Read the cache when this panel first mounts (i.e. when the user reaches
  // the Parameters step), so it reflects the latest job table load.
  const [snapshot] = useState(() => getCachedJobEndpoints());
  const [query, setQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedJob, setExpandedJob] = useState<string | null>(null);

  const endpoints = snapshot?.endpoints ?? [];
  const categories = Array.from(new Set(endpoints.map(e => e.category).filter((c): c is string => !!c))).sort((a, b) => a.localeCompare(b));
  const templates = Array.from(new Set(endpoints.map(e => e.template).filter((t): t is string => !!t))).sort((a, b) => a.localeCompare(b));
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [templateFilter, setTemplateFilter] = useState('all');
  const q = query.trim().toLowerCase();
  const filtered = endpoints.filter(e => {
    if (categoryFilter !== 'all' && e.category !== categoryFilter) return false;
    if (templateFilter !== 'all' && e.template !== templateFilter) return false;
    if (!q) return true;
    return (
      e.jobName.toLowerCase().includes(q) ||
      e.service.toLowerCase().includes(q) ||
      e.url.toLowerCase().includes(q)
    );
  });

  // Group by job for a scannable service → URL listing.
  const groups = new Map<string, CachedJobEndpoint[]>();
  for (const e of filtered) {
    const list = groups.get(e.jobName) ?? [];
    list.push(e);
    groups.set(e.jobName, list);
  }
  const jobNames = Array.from(groups.keys());

  // Auto-expand when the filter narrows to a single job, collapse otherwise.
  useEffect(() => {
    if (q && jobNames.length === 1) {
      setExpandedJob(jobNames[0]);
    }
  }, [q]);

  const handleCopy = async (e: CachedJobEndpoint) => {
    const ok = await copyTextToClipboard(e.url);
    const key = `${e.jobName}:${e.service}`;
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(current => (current === key ? null : current)), 2000);
    }
    onCopy(ok, `${e.jobName} → ${e.service}`);
  };

  return (
    <aside className="overflow-hidden rounded-lg border border-border bg-card flex flex-col max-h-[60vh] lg:max-h-none lg:sticky lg:top-0">
      <div className="flex items-center gap-2 bg-muted/40 px-4 py-2.5 text-sm font-semibold border-b border-border">
        <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>Existing services</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          {endpoints.length} available
        </span>
      </div>
      <div className="flex flex-col gap-3 px-4 py-3 overflow-y-auto">
        <p className="text-xs text-muted-foreground">Copy &amp; paste into parameters</p>
        {endpoints.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-sm text-muted-foreground">
            No service endpoints found in the cached job list. Deploy a job that exposes
            endpoints, or refresh the jobs table to renew the snapshot.
          </p>
        ) : (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Filter by job, service or URL…"
                className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
            {(categories.length > 0 || templates.length > 0) && (
              <div className="flex gap-2">
                {categories.length > 0 && (
                  <select
                    value={categoryFilter}
                    onChange={e => setCategoryFilter(e.target.value)}
                    className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs cursor-pointer"
                    title="Filter by category"
                  >
                    <option value="all">All categories</option>
                    {categories.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                )}
                {templates.length > 0 && (
                  <select
                    value={templateFilter}
                    onChange={e => setTemplateFilter(e.target.value)}
                    className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs cursor-pointer"
                    title="Filter by template"
                  >
                    <option value="all">All templates</option>
                    {templates.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                )}
              </div>
            )}
            {groups.size === 0 ? (
              <p className="text-center text-sm text-muted-foreground">No endpoints match “{query.trim()}”.</p>
            ) : (
              <div className="space-y-2">
                {jobNames.map(jobName => {
                  const list = groups.get(jobName)!;
                  const expanded = expandedJob === jobName;
                  return (
                    <div key={jobName} className="overflow-hidden rounded-md border border-border/70">
                      <button
                        type="button"
                        onClick={() => setExpandedJob(expanded ? null : jobName)}
                        aria-expanded={expanded}
                        className={`flex w-full items-center gap-2 px-3 py-2 text-left transition-colors ${expanded ? 'bg-muted/70' : 'hover:bg-muted/50'}`}
                      >
                        <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${expanded ? 'rotate-180' : '-rotate-90'}`} />
                        <code className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">{jobName}</code>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {list.length} service{list.length !== 1 ? 's' : ''}
                        </span>
                      </button>
                      {expanded && (
                        <div className="border-t border-border/60">
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-3 pt-1.5 text-[11px] text-muted-foreground">
                            {list[0].category && (
                              <span className="rounded bg-primary/10 px-1.5 py-px font-semibold uppercase text-primary">{list[0].category}</span>
                            )}
                            {list[0].template && <span className="font-mono" title={`Template: ${list[0].template}`}>{list[0].template}</span>}
                            <span>ns: {list[0].owner}</span>
                          </div>
                          <ul className="divide-y divide-border/60">
                            {list.map(e => {
                              const key = `${e.jobName}:${e.service}`;
                              const copied = copiedKey === key;
                              return (
                                <li key={key} className="flex items-center gap-2 px-3 py-1.5">
                                  <div className="min-w-0 flex-1">
                                    <p className="truncate text-[13px] font-medium">{e.service}</p>
                                    <p className="truncate font-mono text-xs text-muted-foreground" title={e.url}>
                                      {e.url}
                                    </p>
                                  </div>
                                  <a
                                    href={e.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="shrink-0 rounded p-1.5 hover:bg-accent"
                                    title={`Open ${e.service} endpoint`}
                                  >
                                    <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() => handleCopy(e)}
                                    className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                                    title={`Copy ${e.service} URL`}
                                  >
                                    {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5 text-muted-foreground" />}
                                    {copied ? 'Copied' : 'Copy'}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

// ── Pool node labels quick reference ──
// Sidebar companion for the System step: always visible so users can look up
// and copy node label keys/values while filling in system parameters
// (e.g. nodeSelectors). Labels are grouped by key, one value per row.
function NodeLabelsReference({ labels, onCopy }: { labels: string[]; onCopy: (ok: boolean, label: string) => void }) {
  const [query, setQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const groups = new Map<string, string[]>();
  for (const encoded of labels) {
    const idx = encoded.indexOf(':');
    const key = (idx < 0 ? encoded : encoded.slice(0, idx)).trim();
    const value = (idx < 0 ? '' : encoded.slice(idx + 1)).trim();
    if (!key) continue;
    const list = groups.get(key) ?? [];
    if (!list.includes(value)) list.push(value);
    groups.set(key, list);
  }
  const keys = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b));
  const q = query.trim().toLowerCase();
  const visibleKeys = keys.filter(k =>
    !q || k.toLowerCase().includes(q) || groups.get(k)!.some(v => v.toLowerCase().includes(q))
  );

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      const id = `${key}:${value}`;
      setCopiedKey(id);
      setTimeout(() => setCopiedKey(current => (current === id ? null : current)), 2000);
    }
    onCopy(ok, `${key}: ${value}`);
  };

  return (
    <aside className="overflow-hidden rounded-lg border border-border bg-card flex flex-col max-h-[60vh] lg:max-h-none lg:sticky lg:top-0">
      <div className="flex items-center gap-2 bg-muted/40 px-4 py-2.5 text-sm font-semibold border-b border-border">
        <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>Pool node labels</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          {labels.length} available
        </span>
      </div>
      <div className="flex flex-col gap-3 px-4 py-3 overflow-y-auto">
        <p className="text-xs text-muted-foreground">Copy &amp; paste into system parameters</p>
        {keys.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-sm text-muted-foreground">
            No node labels found in the pool.
          </p>
        ) : (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Filter by key or value…"
                className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
            {visibleKeys.length === 0 ? (
              <p className="text-center text-sm text-muted-foreground">No labels match “{query.trim()}”.</p>
            ) : (
              <div className="space-y-2">
                {visibleKeys.map(k => (
                  <div key={k} className="overflow-hidden rounded-md border border-border/70">
                    <div className="bg-muted/50 px-3 py-1.5">
                      <code className="block truncate text-xs font-semibold text-foreground" title={k}>{k}</code>
                    </div>
                    <ul className="divide-y divide-border/60">
                      {groups.get(k)!.map(v => {
                        const id = `${k}:${v}`;
                        const copied = copiedKey === id;
                        return (
                          <li key={id} className="flex items-center gap-2 px-3 py-1.5">
                            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={v}>
                              {v || <span className="italic">(empty)</span>}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopy(k, v)}
                              className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                              title={`Copy ${k}: ${v}`}
                            >
                              {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5 text-muted-foreground" />}
                              {copied ? 'Copied' : 'Copy'}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function JobsContent() {
  const { userSpaces, selectedUserSpace, loadConnectionState } = useConnectionStore();

  // Namespace filter: null means "all", otherwise the selected space name
  // undefined = not yet initialised (don't fetch yet)
  const [namespaceFilter, setNamespaceFilter] = useState<string | null | undefined>(undefined);
  const initialised = useRef(false);
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 10;

  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [actionMsg, setActionMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Service logs modal
  const [serviceLogsOpen, setServiceLogsOpen] = useState(false);
  const [serviceLogs, setServiceLogs] = useState('');
  const [serviceLogsLoading, setServiceLogsLoading] = useState(false);
  const [serviceLogTail, setServiceLogTail] = useState(100);
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);

  // Deploy modal
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployStep, setDeployStep] = useState(0);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [categoriesLoading, setCategoriesLoading] = useState(false);
  const [categoriesLoaded, setCategoriesLoaded] = useState(0);
  const [categoriesTotal, setCategoriesTotal] = useState(0);
  const categoriesRunRef = useRef(0);
  const [selectedCategory, setSelectedCategory] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState('');
  const [templateData, setTemplateData] = useState<TemplateData | null>(null);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [params, setParams] = useState<Record<string, TemplateParam>>({});
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [jobName, setJobName] = useState('');
  const [deploying, setDeploying] = useState(false);
  const [availableLabels, setAvailableLabels] = useState<string[]>([]);
  const [randomSuffix, setRandomSuffix] = useState(true);
  const [baseParams, setBaseParams] = useState<Record<string, TemplateParam>>({});
  const [baseValues, setBaseValues] = useState<Record<string, unknown>>({});
  const [baseLoading, setBaseLoading] = useState(false);

  const [editJob, setEditJob] = useState<Job | null>(null);
  const [editTemplateData, setEditTemplateData] = useState<TemplateData | null>(null);
  const [editParams, setEditParams] = useState<Record<string, TemplateParam>>({});
  const [editValues, setEditValues] = useState<Record<string, unknown>>({});
  const [editLoading, setEditLoading] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const editRequestRef = useRef(0);

  // Logs modal
  const [logsJob, setLogsJob] = useState<Job | null>(null);
  const [logsTab, setLogsTab] = useState<'job' | 'status' | 'logs'>('job');
  const [jobLogs, setJobLogs] = useState<Record<string, string>>({});
  const [jobMeta, setJobMeta] = useState('');
  const [jobStatus, setJobStatus] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [followLogs, setFollowLogs] = useState(true);
  const [autoScrollLogs, setAutoScrollLogs] = useState(true);
  const logStreamStopRef = useRef<(() => void) | null>(null);
  const logsScrollRef = useRef<HTMLDivElement | null>(null);
  // Each pod's <pre> gets its own ref so auto-scroll targets the inner
  // scrollable log box (which has max-h-80 overflow-y-auto), not the modal.
  const podLogRefs = useRef<Map<string, HTMLPreElement>>(new Map());

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [templateFilter, setTemplateFilter] = useState<string>('all');
  const [sortKey, setSortKey] = useState<'name' | 'status' | 'endpoints'>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const statusOptions = ['all', ...Array.from(new Set(jobs.map(j => (j.suspended ? 'Suspended' : j.status) || 'Unknown')))];
  const categoryOptions = ['all', ...Array.from(new Set(jobs.map(j => getJobCategory(j)))).sort((a, b) => a.localeCompare(b))];
  const templateOptions = ['all', ...Array.from(new Set(jobs.map(j => (j.template || '').trim()).filter(t => t !== ''))).sort((a, b) => a.localeCompare(b))];
  const filteredJobs = jobs
    .filter(j => {
      if (statusFilter !== 'all') {
        const s = j.suspended ? 'Suspended' : j.status;
        if (s !== statusFilter) return false;
      }
      if (categoryFilter !== 'all' && getJobCategory(j) !== categoryFilter) return false;
      if (templateFilter !== 'all' && (j.template || '').trim() !== templateFilter) return false;
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return j.name.toLowerCase().includes(q) || j.owner.toLowerCase().includes(q) ||
        Object.keys(j.endpoint || {}).some(k => k.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      const d = sortDir === 'asc' ? 1 : -1;
      if (sortKey === 'status') return ((a.suspended ? 'Suspended' : a.status) || '').localeCompare((b.suspended ? 'Suspended' : b.status) || '') * d;
      if (sortKey === 'endpoints') return (Object.keys(a.endpoint || {}).length - Object.keys(b.endpoint || {}).length) * d;
      return a.name.localeCompare(b.name) * d;
    });

  const allSelected = filteredJobs.length > 0 && filteredJobs.every(j => selectedIds.has(j.job_id));
  const toggleSelectAll = () => setSelectedIds(allSelected ? new Set() : new Set(filteredJobs.map(j => j.job_id)));
  const toggleSelect = (id: string) => setSelectedIds(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s; });

  const handleBulkDelete = async () => {
    setBulkDeleting(true);
    const toDelete = jobs.filter(j => selectedIds.has(j.job_id));
    const errors: string[] = [];
    for (const job of toDelete) {
      try {
        const result = await kalavaiApi.deleteJob(job.name, job.owner);
        if (result?.error) errors.push(`${job.name}: ${result.error}`);
      } catch (err) { errors.push(`${job.name}: ${err}`); }
    }
    setBulkDeleting(false); setBulkDeleteConfirm(false); setSelectedIds(new Set());
    if (errors.length) showMsg('error', `Some deletions failed: ${errors.join('; ')}`);
    else showMsg('success', `Deleted ${toDelete.length} job(s)`);
    await loadJobs(namespaceFilter ?? null);
  };

  const loadServiceLogs = async () => {
    setServiceLogsLoading(true);
    try {
      const data = await kalavaiApi.fetchServiceLogs(serviceLogTail);
      if (!data || typeof data !== 'object') {
        setServiceLogs('No logs available');
        return;
      }
      if (data.error) { setServiceLogs(`Error: ${data.error}`); return; }
      const entries = Object.entries(data as Record<string, { logs?: string; pod?: { spec?: { node_name?: string } } }>);
      if (entries.length === 0) {
        setServiceLogs('No service pod found (label: app=kalavai-watcher-service in namespace kalavai).\nThe Kalavai watcher service may not be running in this environment.');
        return;
      }
      const lines: string[] = [];
      for (const [name, info] of entries) {
        const node = info?.pod?.spec?.node_name ?? 'unknown';
        lines.push('------');
        lines.push(`--> Service: ${name} in ${node}`);
        lines.push('------');
        lines.push(info?.logs ?? '(no log output)');
        lines.push('');
      }
      setServiceLogs(lines.join('\n'));
    } catch (err) { setServiceLogs(`Error: ${err}`); }
    finally { setServiceLogsLoading(false); }
  };

  const openServiceLogs = async () => {
    setServiceLogsOpen(true);
    await loadServiceLogs();
  };

  const showMsg = (type: 'success' | 'error', text: string) => {
    setActionMsg({ type, text });
    setTimeout(() => setActionMsg(null), 4000);
  };

  const copyEndpoint = async (jobId: string, name: string, url: string) => {
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedEndpoint(`${jobId}:${name}`);
      setTimeout(() => setCopiedEndpoint(null), 2000);
      showMsg('success', `Copied ${name} endpoint to clipboard`);
    } else {
      showMsg('error', 'Failed to copy endpoint to clipboard');
    }
  };

  // On mount: load connection state so userSpaces / selectedUserSpace are populated
  useEffect(() => {
    loadConnectionState();
  }, []);

  // Once selectedUserSpace is known, set it as the default filter exactly once.
  // If the store has loaded but there are no user spaces, fall back to "all" (null).
  const { isConnected } = useConnectionStore();
  useEffect(() => {
    if (initialised.current) return;
    if (selectedUserSpace) {
      initialised.current = true;
      setNamespaceFilter(selectedUserSpace);
    } else if (isConnected && userSpaces.length === 0) {
      initialised.current = true;
      setNamespaceFilter(null);
    }
  }, [selectedUserSpace, userSpaces, isConnected]);

  // Fetch jobs whenever namespaceFilter transitions from undefined to a real value,
  // or whenever the user changes it. Skip while still undefined (not yet initialised).
  useEffect(() => {
    if (namespaceFilter === undefined) return;
    setPage(1);
    loadJobs(namespaceFilter);
  }, [namespaceFilter]);

  // Load system-wide base parameters once per modal open so Panel 2 can
  // render overrides from the kalavai-base parent chart schema.
  useEffect(() => {
    if (deployOpen && deployStep === 1 && Object.keys(baseParams).length === 0 && !baseLoading) {
      void loadBaseParams();
    }
  }, [deployOpen, deployStep]);

  const loadJobs = async (ns: string | null) => {
    setIsLoading(true); setError(null);
    try {
      const details = await kalavaiApi.fetchJobDetails(ns ?? undefined);
      if (details?.error) { setError(details.error); return; }
      const formatted: Job[] = (Array.isArray(details) ? details : []).map((job: Job) => ({
        ...job,
        endpoint: Object.fromEntries(
          Object.entries(job.endpoint || {}).map(([n, ep]) => [n, parseEndpointUrl(ep as { port: number | null; address: string; link: string } | string)])
        ),
      }));
      setJobs(formatted);
      // Renew the endpoints snapshot so the Deploy modal's Parameters step can
      // offer copy-paste of pool service endpoints without another API call.
      const endpoints: CachedJobEndpoint[] = [];
      for (const job of formatted) {
        for (const [service, url] of Object.entries(job.endpoint || {})) {
          const href = String(url ?? '').trim();
          if (!href) continue;
          endpoints.push({
            jobName: job.name,
            owner: job.owner,
            service,
            url: href,
            status: job.status,
            template: job.template,
            category: getJobCategory(job),
          });
        }
      }
      endpoints.sort((a, b) =>
        a.jobName.localeCompare(b.jobName) || a.service.localeCompare(b.service)
      );
      setCachedJobEndpoints({ updatedAt: Date.now(), namespace: ns, endpoints });
    } catch (err) { setError(`Failed to load jobs: ${err}`); }
    finally { setIsLoading(false); }
  };

  const loadBaseParams = async () => {
    setBaseLoading(true);
    try {
      const data = await kalavaiApi.fetchTemplateAll(BASE_TEMPLATE_NAME);
      if (data?.error) {
        console.error('[loadBaseParams] error:', data.error);
        setBaseParams({});
        setBaseValues({});
        return;
      }
      const p = buildParams(data);
      setBaseParams(p);
      const defaults: Record<string, unknown> = {};
      Object.entries(p).forEach(([k, v]) => { defaults[k] = v.default; });
      // Preserve any user edits made while loading (e.g. fast navigation).
      setBaseValues(prev => ({ ...defaults, ...prev }));
    } catch (err) {
      console.error('[loadBaseParams] error:', err);
      setBaseParams({});
      setBaseValues({});
    } finally {
      setBaseLoading(false);
    }
  };

  const openDeployModal = async () => {
    setDeployOpen(true); setDeployStep(0); setSelectedCategory(''); setSelectedTemplate('');
    setTemplateData(null); setParams({}); setFormValues({});
    setJobName(''); setRandomSuffix(true);
    setBaseParams({}); setBaseValues({}); setBaseLoading(false);
    // Reuse the short-term cache so reopening the modal doesn't refetch
    // the template list + per-template metadata.
    const cached = getCachedTemplates();
    if (cached) {
      setTemplates(cached);
      setTemplatesLoading(false);
      setCategoriesLoading(false); setCategoriesLoaded(cached.length); setCategoriesTotal(cached.length);
    } else {
      setTemplatesLoading(true);
      setCategoriesLoading(false); setCategoriesLoaded(0); setCategoriesTotal(0);
      try {
        const data = await kalavaiApi.fetchJobTemplates();
        console.log('[fetchJobTemplates] raw response:', data);
        if (data?.error) {
          showMsg('error', `Failed to load templates: ${data.error}`);
          setTemplates([]);
        } else {
          const list: Template[] = Array.isArray(data) ? data : [];
          setTemplates(list.map(t => ({ ...t })));
          setCachedTemplates(list.map(t => ({ name: t.name })));
          // Enrich with `category` annotation from chart metadata so templates can be grouped.
          // Bounded concurrency (avoids N parallel requests) with progress tracking.
          // Fire-and-forget: picker shows a loading indicator until all resolve.
          const runId = ++categoriesRunRef.current;
          setCategoriesLoading(list.length > 0);
          setCategoriesLoaded(0);
          setCategoriesTotal(list.length);
          void (async () => {
            const CONCURRENCY = 5;
            let next = 0;
            const worker = async () => {
              while (categoriesRunRef.current === runId) {
                const i = next++;
                if (i >= list.length) return;
                const t = list[i];
                let category = 'Other';
                try {
                  const meta = await kalavaiApi.fetchTemplateMetadata(t.name);
                  if (categoriesRunRef.current !== runId) return;
                  category = getTemplateCategory(meta);
                } catch {
                  if (categoriesRunRef.current !== runId) return;
                }
                setTemplates(prev => prev.map(p => p.name === t.name ? { ...p, category } : p));
                updateCachedTemplateCategory(t.name, category);
                if (categoriesRunRef.current === runId) {
                  setCategoriesLoaded(prev => prev + 1);
                }
              }
            };
            await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, () => worker()));
            if (categoriesRunRef.current === runId) {
              setCategoriesLoading(false);
            }
          })();
        }
      } catch (err) {
        console.error('[fetchJobTemplates] error:', err);
        showMsg('error', `Failed to load templates: ${err}`);
        setTemplates([]);
      }
      finally { setTemplatesLoading(false); }
    }
    try {
      const devices = await kalavaiApi.fetchDevices();
      const nodeNames = (Array.isArray(devices) ? devices : []).map((d: { name: string }) => d.name);
      if (nodeNames.length > 0) {
        const labelsResult = await kalavaiApi.getNodeLabels(nodeNames);
        const labelSet = new Set<string>();
        Object.values(labelsResult?.labels || {}).forEach((nl) => {
          Object.entries(nl as Record<string, string>).forEach(([k, v]) => labelSet.add(`${k}: ${v}`));
        });
        setAvailableLabels(Array.from(labelSet).sort());
      }
    } catch { setAvailableLabels([]); }
  };

  const loadTemplateDetails = async (name: string) => {
    setSelectedTemplate(name); setTemplateData(null); setParams({});
    setTemplateLoading(true);
    try {
      const data = await kalavaiApi.fetchTemplateAll(name);
      setTemplateData(data);
      // Sync resolved category back into the list entry (covers race where
      // metadata enrichment hadn't finished before selection).
      const category = getTemplateCategory(data?.metadata);
      setTemplates(prev => prev.map(p => p.name === name ? { ...p, category } : p));
      updateCachedTemplateCategory(name, category);
      if (!selectedCategory) setSelectedCategory(category);
      const p = buildParams(data);
      setParams(p);
      const defaults: Record<string, unknown> = {};
      Object.entries(p).forEach(([k, v]) => { defaults[k] = v.default; });
      setFormValues(defaults);
    } catch (err) { showMsg('error', `Failed to load template: ${err}`); }
    finally { setTemplateLoading(false); }
  };

  const handleDeploy = async () => {
    if (!jobName.trim() || !selectedTemplate) return;
    setDeploying(true);
    try {
      // Debug: Log the formValues structure to verify nested object handling
      console.log('[handleDeploy] formValues structure:', JSON.stringify(formValues, null, 2));
      console.log('[handleDeploy] Object parameters in formValues:', 
        Object.entries(formValues)
          .filter(([_, value]) => typeof value === 'object' && value !== null && !Array.isArray(value))
          .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      );
      
      // Cast all form values based on their schema types, then merge
      // system-wide base overrides with template-specific values into a
      // single `values` payload (template-specific wins on conflict).
      const castedValues = castFormValues(formValues, params);
      const castedBase = castFormValues(baseValues, baseParams);
      console.log('[handleDeploy] Casted values:', JSON.stringify(castedValues, null, 2));
      console.log('[handleDeploy] Casted base values:', JSON.stringify(castedBase, null, 2));
      const mergedValues = { ...castedBase, ...castedValues };
      
      const payload: Parameters<typeof kalavaiApi.deployJob>[0] = {
        name: jobName.toLowerCase().trim(),
        template_name: selectedTemplate,
        template_version: templateData?.metadata?.version ?? undefined,
        values: mergedValues,
        force_namespace: namespaceFilter ?? undefined,
        random_suffix: randomSuffix,
      };
      const result = await kalavaiApi.deployJob(payload);
      if (result?.error) { showMsg('error', result.error); }
      else { showMsg('success', `Job "${jobName}" submitted`); setDeployOpen(false); await loadJobs(namespaceFilter ?? null); }
    } catch (err) { showMsg('error', `Deploy failed: ${err}`); }
    finally { setDeploying(false); }
  };

  const closeEditModal = () => {
    editRequestRef.current += 1;
    setEditJob(null);
    setEditTemplateData(null);
    setEditParams({});
    setEditValues({});
    setEditError(null);
    setEditLoading(false);
  };

  const openEditModal = async (job: Job) => {
    const requestId = ++editRequestRef.current;
    setEditJob(job);
    setEditTemplateData(null);
    setEditParams({});
    setEditValues({});
    setEditError(null);
    setEditLoading(true);
    const templateName = getJobTemplateName(job);
    if (!templateName) {
      setEditError('This job does not have a template schema to edit.');
      setEditLoading(false);
      return;
    }
    try {
      const data = await kalavaiApi.fetchTemplateAll(templateName);
      if (requestId !== editRequestRef.current) return;
      if (!data || data.error) {
        setEditError(data?.error ? String(data.error) : 'Failed to load the template schema.');
        return;
      }
      if (data.schema?.error) {
        setEditError(String(data.schema.error));
        return;
      }
      const currentValues = getJobTemplateValues(job);
      const templateValues = isRecord(data.values) ? data.values : {};
      const values = mergeValueObjects(
        mergeValueObjects(templateValues, getSchemaDefaultValues(data.schema)),
        currentValues
      );
      const nextParams = buildParams({ ...data, values });
      setEditTemplateData(data);
      setEditParams(nextParams);
      setEditValues(getParamsValues(nextParams));
    } catch (err) {
      if (requestId === editRequestRef.current) setEditError(`Failed to load template: ${err}`);
    } finally {
      if (requestId === editRequestRef.current) setEditLoading(false);
    }
  };

  const handleUpdate = async () => {
    if (!editJob || !editTemplateData || editSaving) return;
    const missing = getMissingRequired(editParams, editValues);
    if (missing.length > 0) {
      setEditError(`Required fields missing: ${missing.join(', ')}`);
      return;
    }
    setEditSaving(true);
    setEditError(null);
    try {
      const castedValues = castFormValues(editValues, editParams);
      const values = { ...getJobTemplateValues(editJob), ...castedValues };
      const payload: Parameters<typeof kalavaiApi.updateJob>[0] = {
        name: editJob.name,
        force_namespace: editJob.owner || namespaceFilter || undefined,
        values,
        template_version: getJobTemplateVersion(editJob),
      };
      const result = await kalavaiApi.updateJob(payload);
      if (result?.error) {
        setEditError(String(result.error));
        return;
      }
      showMsg('success', `Job "${editJob.name}" updated`);
      closeEditModal();
      await loadJobs(namespaceFilter ?? null);
    } catch (err) {
      setEditError(`Update failed: ${err}`);
    } finally {
      setEditSaving(false);
    }
  };

  const handleDelete = async (job: Job) => {
    try {
      const result = await kalavaiApi.deleteJob(job.name, job.owner);
      if (result?.error) { showMsg('error', result.error); }
      else { showMsg('success', `Job "${job.name}" deleted`); setDeleteConfirm(null); await loadJobs(namespaceFilter ?? null); }
    } catch (err) { showMsg('error', `Delete failed: ${err}`); }
  };

  const [suspendingIds, setSuspendingIds] = useState<Set<string>>(new Set());
  const [suspendConfirm, setSuspendConfirm] = useState<Job | null>(null);

  const handleSuspendToggle = async (job: Job) => {
    const suspend = !(job.suspended ?? (String(job.status).toLowerCase() === 'suspended'));
    setSuspendingIds(prev => new Set(prev).add(job.job_id));
    try {
      const result = await kalavaiApi.suspendJob(job.name, suspend, job.owner);
      if (result?.error) { showMsg('error', result.error); }
      else {
        showMsg('success', suspend ? `Job "${job.name}" suspended` : `Job "${job.name}" resumed`);
        await loadJobs(namespaceFilter ?? null);
      }
    } catch (err) { showMsg('error', `${suspend ? 'Suspend' : 'Resume'} failed: ${err}`); }
    finally {
      setSuspendConfirm(null);
      setSuspendingIds(prev => { const s = new Set(prev); s.delete(job.job_id); return s; });
    }
  };

  const stopLogStream = () => {
    logStreamStopRef.current?.();
    logStreamStopRef.current = null;
  };

  const parseSnapshotLogs = (data: unknown): Record<string, string> => {
    const parsed: Record<string, string> = {};
    const root = (data as Record<string, unknown>) || {};
    // Flat shape from /fetch_job_logs: {pod: {logs, describe}}
    // (tolerate legacy nested {label: {pod: {logs}}} too)
    for (const [key, value] of Object.entries(root)) {
      if (key === 'error') continue;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const v = value as Record<string, unknown>;
        if ('logs' in v || 'describe' in v) {
          parsed[key] = typeof v.logs === 'string' ? v.logs : 'Logs not ready yet';
          continue;
        }
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [pod, info] of Object.entries(value as Record<string, { logs?: string }>)) {
          parsed[pod] = typeof info?.logs === 'string' ? info.logs : 'Logs not ready yet';
        }
      }
    }
    return parsed;
  };

  const extractStreamLine = (event: unknown): { pod: string; line: string } | null => {
    if (typeof event !== 'object' || event === null) return null;
    const e = event as Record<string, unknown>;
    if (e.end) return null; // terminal marker: stop spinning
    for (const key of ['log', 'logs', 'line', 'message', 'content', 'output']) {
      const v = e[key];
      if (v === null || v === undefined || v === '') continue;
      const line = Array.isArray(v) ? v.map(String).join('\n') : String(v);
      const pod = String(e.pod ?? e.pod_name ?? e.name ?? 'unknown');
      return { pod, line };
    }
    return null;
  };

  const startLogStream = (job: Job) => {
    stopLogStream();
    setLogsLoading(true);
    // Safety: never spin forever if the watcher sends no frames
    const safety = setTimeout(() => setLogsLoading(false), 15000);
    logStreamStopRef.current = kalavaiApi.streamJobLogs(
      job.job_id,
      (event) => {
        if (typeof event !== 'object' || event === null) return;
        if ('error' in event || 'raw' in event) {
          const msg = String((event as { error?: unknown; raw?: unknown }).error ?? (event as { raw?: unknown }).raw ?? 'Unknown stream error');
          setJobLogs(prev => ({ ...prev, error: msg }));
          setLogsLoading(false);
          clearTimeout(safety);
          return;
        }
        const parsed = extractStreamLine(event);
        if (!parsed) { setLogsLoading(false); return; } // status/end frame: stop spinner, keep waiting
        clearTimeout(safety);
        setLogsLoading(false);
        setJobLogs(prev => ({ ...prev, [parsed.pod]: `${prev[parsed.pod] ?? ''}${parsed.line}${parsed.line.endsWith('\n') ? '' : '\n'}` }));
      },
      { force_namespace: job.owner }
    );
  };

  const loadSnapshotLogs = async (job: Job) => {
    setLogsLoading(true);
    try {
      const data = await kalavaiApi.fetchJobLogs(job.job_id, job.owner);
      if (data?.error) { setJobLogs({ error: data.error }); return; }
      setJobLogs(parseSnapshotLogs(data));
    } catch (err) { setJobLogs({ error: String(err) }); }
    finally { setLogsLoading(false); }
  };

  const openLogs = (job: Job) => {
    setLogsJob(job); setLogsTab('logs'); setJobLogs({});
    setJobMeta(job.spec ? JSON.stringify(job.spec, null, 2) : 'Job spec pending...');
    setJobStatus(job.conditions ? JSON.stringify(job.conditions, null, 2) : 'Status pending...');
    // The effect below ([followLogs, logsJob?.job_id, logsTab]) starts the
    // stream / snapshot load once logsJob is set. Don't start it here too,
    // or two streams race and the first abort kills the second.
  };

  const refreshLogs = async () => {
    if (!logsJob) return;
    stopLogStream();
    setJobLogs({});
    if (followLogs) startLogStream(logsJob);
    else await loadSnapshotLogs(logsJob);
  };

  // (Re)start or stop the stream when follow toggles or the modal job changes
  useEffect(() => {
    if (!logsJob || logsTab !== 'logs') { stopLogStream(); return; }
    if (followLogs) startLogStream(logsJob);
    else { stopLogStream(); void loadSnapshotLogs(logsJob); }
    return stopLogStream;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followLogs, logsJob?.job_id, logsTab]);

  // Auto-scroll to newest lines while following (opt-in via checkbox).
  // Scrolls each pod's own <pre> box, in a layout effect so it runs after
  // the DOM updates with the new lines (plain useEffect can miss the paint).
  // Uses rAF to run after the browser lays out the new content.
  useLayoutEffect(() => {
    if (!autoScrollLogs || logsTab !== 'logs') return;
    const frame = requestAnimationFrame(() => {
      for (const el of podLogRefs.current.values()) {
        el.scrollTop = el.scrollHeight;
      }
      // Fallback: also keep the outer modal scrolled down
      const outer = logsScrollRef.current;
      if (outer) outer.scrollTop = outer.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [jobLogs, autoScrollLogs, logsTab]);

  // Stop the stream when the modal closes
  useEffect(() => {
    if (!logsJob) stopLogStream();
  }, [logsJob]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  // True when this param or any nested descendant is marked required in the schema.
  // Used so objects containing required children stay in the visible Parameters
  // section instead of being hidden under Advanced parameters.
  const containsRequired = (p: TemplateParam): boolean => {
    if (p.required) return true;
    if (p.properties) return Object.values(p.properties).some(containsRequired);
    return false;
  };

  const requiredParams = Object.values(params).filter(containsRequired);
  const optionalParams = Object.values(params).filter(p => !containsRequired(p));
  const missingRequired = getMissingRequired(params, formValues);
  const missingBaseRequired = getMissingRequired(baseParams, baseValues);
  const canDeploy = jobName.trim() !== '' && missingRequired.length === 0 && missingBaseRequired.length === 0;
  const editMissingRequired = getMissingRequired(editParams, editValues);
  const editEntries = Object.values(editParams);
  const editObjectParams = editEntries.filter(p => hasType(p.type, 'object'));
  const editScalarParams = editEntries.filter(p => !hasType(p.type, 'object'));

  // Group templates by their Helm `category` annotation for the category-first picker.
  const templateCategories = Array.from(new Set(templates.map(t => t.category || 'Other'))).sort((a, b) => {
    if (a === 'Other') return 1;
    if (b === 'Other') return -1;
    return a.localeCompare(b);
  });
  const categoryTemplates = selectedCategory
    ? templates.filter(t => (t.category || 'Other') === selectedCategory)
    : [];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-3xl font-bold">Job Deployments</h1>
          <p className="text-muted-foreground">Manage AI workloads deployed across your pool.</p>
        </div>
        <div className="flex gap-2 items-center">
          <button onClick={() => loadJobs(namespaceFilter ?? null)} className="flex items-center gap-2 px-3 py-2 border border-border rounded-md text-sm hover:bg-accent" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </button>
          <button onClick={openServiceLogs} className="flex items-center gap-2 px-3 py-2 border border-border rounded-md text-sm hover:bg-accent" title="Kalavai service logs">
            <Info className="w-4 h-4" />
          </button>
          {selectedIds.size > 0 && (
            <button onClick={() => setBulkDeleteConfirm(true)}
              className="flex items-center gap-2 px-3 py-2 border border-red-500 text-red-500 rounded-md text-sm hover:bg-red-500/10">
              <Trash2 className="w-4 h-4" /> Delete ({selectedIds.size})
            </button>
          )}
          <button onClick={openDeployModal} className="flex items-center gap-2 bg-primary text-primary-foreground px-4 py-2 rounded-md text-sm font-medium hover:bg-primary/90">
            <Plus className="w-4 h-4" /> Deploy Job
          </button>
        </div>
      </div>

      {/* Namespace filter */}
      {userSpaces.length > 0 && (
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
            <Filter className="w-3.5 h-3.5" />
            <span className="font-medium">Namespace:</span>
          </div>
          <button
            onClick={() => setNamespaceFilter(null)}
            className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors shrink-0 ${
              namespaceFilter === null
                ? 'bg-primary text-primary-foreground border-primary'
                : 'border-border text-muted-foreground hover:border-primary/50 hover:text-foreground'
            }`}
          >
            All
          </button>
          <select
            value={namespaceFilter ?? ''}
            onChange={(e) => setNamespaceFilter(e.target.value || null)}
            className={`text-xs border rounded-lg px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-primary cursor-pointer transition-colors ${
              namespaceFilter !== null
                ? 'bg-primary text-primary-foreground border-primary'
                : 'bg-muted border-border text-muted-foreground'
            }`}
          >
            <option value="">Select namespace…</option>
            {userSpaces.map((space) => (
              <option key={space} value={space}>{space}</option>
            ))}
          </select>
        </div>
      )}

      {/* Toast */}
      {actionMsg && (
        <div className={`flex items-center gap-2 px-4 py-3 rounded-md text-sm font-medium border ${actionMsg.type === 'success' ? 'bg-green-100 text-green-800 border-green-200' : 'bg-red-100 text-red-800 border-red-200'}`}>
          {actionMsg.type === 'success' ? <CheckCircle className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          {actionMsg.text}
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 px-4 py-3 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {/* Jobs list — dense rows, expandable per job */}
      <div className="space-y-3">
        {/* Toolbar: search, filter, sort */}
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="Search jobs, namespaces, endpoints…"
              className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary" />
          </div>
          <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
            className="rounded-md border border-border bg-background px-3 py-2 text-sm cursor-pointer">
            {statusOptions.map(s => <option key={s} value={s}>{s === 'all' ? 'All statuses' : s}</option>)}
          </select>
          <select value={categoryFilter} onChange={e => { setCategoryFilter(e.target.value); setPage(1); }}
            className="rounded-md border border-border bg-background px-3 py-2 text-sm cursor-pointer" title="Filter by category">
            {categoryOptions.map(c => <option key={c} value={c}>{c === 'all' ? 'All categories' : c}</option>)}
          </select>
          <select value={templateFilter} onChange={e => { setTemplateFilter(e.target.value); setPage(1); }}
            className="rounded-md border border-border bg-background px-3 py-2 text-sm cursor-pointer" title="Filter by template">
            {templateOptions.map(t => <option key={t} value={t}>{t === 'all' ? 'All templates' : t}</option>)}
          </select>
          <select value={sortKey} onChange={e => setSortKey(e.target.value as 'name' | 'status' | 'endpoints')}
            className="rounded-md border border-border bg-background px-3 py-2 text-sm cursor-pointer" title="Sort by">
            <option value="name">Name</option>
            <option value="status">Status</option>
            <option value="endpoints">Endpoints</option>
          </select>
          <button onClick={() => setSortDir(d => d === 'asc' ? 'desc' : 'asc')} className="rounded-md border border-border px-3 py-2 text-sm hover:bg-accent" title={sortDir === 'asc' ? 'Ascending' : 'Descending'}>
            {sortDir === 'asc' ? '↑' : '↓'}
          </button>
          <span className="ml-auto text-xs text-muted-foreground px-1">{filteredJobs.length} job{filteredJobs.length !== 1 ? 's' : ''}</span>
        </div>
        {filteredJobs.length > 0 && (
          <div className="flex items-center justify-between text-xs text-muted-foreground px-1">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-4 h-4 rounded accent-primary cursor-pointer" />
              {selectedIds.size > 0 ? `${selectedIds.size} selected` : 'Select all'}
            </label>
          </div>
        )}
        {jobs.length === 0 ? (
          <div className="bg-card border border-dashed border-border rounded-xl p-10 text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Boxes className="h-6 w-6" />
            </div>
            <p className="font-medium">No jobs deployed yet</p>
            <p className="text-sm text-muted-foreground mt-1">Deploy your first AI workload to see it here.</p>
            <button onClick={openDeployModal} className="mt-4 inline-flex items-center gap-2 bg-primary text-primary-foreground px-4 py-2 rounded-md text-sm font-medium hover:bg-primary/90">
              <Plus className="w-4 h-4" /> Deploy Job
            </button>
          </div>
        ) : filteredJobs.length === 0 ? (
          <div className="bg-card border border-dashed border-border rounded-xl p-8 text-center text-sm text-muted-foreground">
            No jobs match the current search or filters. Clear search or filters to see all jobs.
          </div>
        ) : (
          <>
            <ul className="overflow-hidden rounded-xl border border-border bg-card divide-y divide-border/60">
              {filteredJobs.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((job) => {
                const isSuspended = job.suspended ?? (String(job.status).toLowerCase() === 'suspended');
                const busy = suspendingIds.has(job.job_id);
                const selected = selectedIds.has(job.job_id);
                const expanded = expandedId === job.job_id;
                const endpoints = Object.entries(job.endpoint || {});
                return (
                  <li key={job.job_id} className={`transition-colors ${selected ? 'bg-primary/[0.04]' : expanded ? 'bg-muted/30' : 'hover:bg-muted/30'}`}>
                    {/* Row */}
                    <div className="flex items-center gap-3 px-4 py-3">
                      <input type="checkbox" checked={selected} onChange={() => toggleSelect(job.job_id)}
                        className="w-4 h-4 rounded accent-primary cursor-pointer shrink-0" aria-label={`Select ${job.name}`} />
                      {categoryBadge(getJobCategory(job))}
                      <button onClick={() => setExpandedId(expanded ? null : job.job_id)} className="min-w-0 flex-1 text-left" aria-expanded={expanded}>
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-semibold text-[14px]">{job.name}</span>
                          {job.template && (
                            <span className="shrink-0 truncate rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground" title={`Template: ${job.template}`}>
                              {job.template}
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                          <span className="truncate">ns: {job.owner}</span>
                          {job.workers && <span>workers: {job.workers}</span>}
                          <span>{endpoints.length} endpoint{endpoints.length !== 1 ? 's' : ''}</span>
                        </span>
                      </button>
                      <span className="hidden sm:block shrink-0">{statusBadge(job.status, job.suspended)}</span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button onClick={() => { void openEditModal(job); }} className="p-1.5 hover:bg-accent rounded" title="Edit job values">
                          <Pencil className="w-4 h-4 text-muted-foreground" />
                        </button>
                        <button onClick={() => openLogs(job)} className="p-1.5 hover:bg-accent rounded" title="Inspect logs & spec">
                          <FileSearch className="w-4 h-4 text-muted-foreground" />
                        </button>
                        <button onClick={() => setSuspendConfirm(job)} disabled={busy} className="p-1.5 hover:bg-accent rounded disabled:opacity-50" title={isSuspended ? 'Resume job' : 'Suspend job'}>
                          {busy ? <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" /> : isSuspended ? <Play className="w-4 h-4 text-green-600" /> : <Pause className="w-4 h-4 text-amber-600" />}
                        </button>
                        {deleteConfirm === job.job_id ? (
                          <span className="flex items-center gap-1">
                            <button onClick={() => handleDelete(job)} className="px-2 py-1 text-xs bg-red-600 text-white rounded hover:bg-red-700">Confirm</button>
                            <button onClick={() => setDeleteConfirm(null)} className="px-2 py-1 text-xs border border-border rounded hover:bg-accent">Cancel</button>
                          </span>
                        ) : (
                          <button onClick={() => setDeleteConfirm(job.job_id)} className="p-1.5 hover:bg-accent rounded" title="Delete job">
                            <Trash2 className="w-4 h-4 text-red-500" />
                          </button>
                        )}
                        <button onClick={() => setExpandedId(expanded ? null : job.job_id)} className="p-1.5 hover:bg-accent rounded" title={expanded ? 'Collapse' : 'Expand'} aria-expanded={expanded}>
                          <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
                        </button>
                      </div>
                    </div>
                    {/* Expanded detail */}
                    {expanded && (
                      <div className="border-t border-border/60 bg-muted/20 px-4 py-3 pl-[68px]">
                        <div className="sm:hidden mb-2">{statusBadge(job.status, job.suspended)}</div>
                        {job.host_nodes && (
                          <div className="mb-2"><ExpandableNodes nodes={job.host_nodes} /></div>
                        )}
                        {endpoints.length === 0 ? (
                          <p className="text-xs text-muted-foreground">No public endpoints</p>
                        ) : (
                          <div className="grid gap-1.5 sm:grid-cols-2">
                            {endpoints.map(([name, url]) => {
                              const href = String(url);
                              const copied = copiedEndpoint === `${job.job_id}:${name}`;
                              return (
                                <div key={name} className="flex items-center gap-1.5 rounded-md bg-card border border-border/50 px-2.5 py-1.5">
                                  <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-w-0 flex-1 items-center gap-1 text-[13px] font-medium text-primary hover:underline" title={href}>
                                    <span className="truncate">{name}</span><ExternalLink className="w-3 h-3 shrink-0" />
                                  </a>
                                  <button onClick={() => copyEndpoint(job.job_id, name, href)} className="p-1 hover:bg-accent rounded shrink-0" title={`Copy ${name} endpoint URL`}>
                                    {copied ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5 text-muted-foreground" />}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="bg-card border border-border rounded-lg overflow-hidden">
              <Pagination page={page} pageSize={PAGE_SIZE} total={filteredJobs.length} onPageChange={setPage} />
            </div>
          </>
        )}
      </div>

      {/* ── Suspend/Resume confirmation ── */}
      {suspendConfirm && (() => {
        const isSuspended = suspendConfirm.suspended ?? (String(suspendConfirm.status).toLowerCase() === 'suspended');
        const busy = suspendingIds.has(suspendConfirm.job_id);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => !busy && setSuspendConfirm(null)}>
            <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-md mx-4" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between px-5 py-4 border-b border-border">
                <h2 className="font-semibold">{isSuspended ? 'Resume job?' : 'Suspend job?'}</h2>
                <button onClick={() => !busy && setSuspendConfirm(null)} className="p-1 hover:bg-accent rounded" disabled={busy}>
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="px-5 py-4 space-y-2">
                <p className="text-sm text-muted-foreground">
                  {isSuspended ? (
                    <>This will resume job <code className="font-semibold text-foreground">"{suspendConfirm.name}"</code> and restart its containers.</>
                  ) : (
                    <>This will suspend job <code className="font-semibold text-foreground">"{suspendConfirm.name}"</code>, stopping all its containers and freeing up the resources they were using.</>
                  )}
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-border">
                <button
                  onClick={() => setSuspendConfirm(null)}
                  disabled={busy}
                  className="px-4 py-2 border border-border rounded-md text-sm hover:bg-accent disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={() => handleSuspendToggle(suspendConfirm)}
                  disabled={busy}
                  className={`flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium text-white disabled:opacity-50 ${isSuspended ? 'bg-green-600 hover:bg-green-700' : 'bg-amber-600 hover:bg-amber-700'}`}
                >
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                  {isSuspended ? 'Resume' : 'Suspend'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {editJob && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => { if (!editSaving) closeEditModal(); }}>
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-5xl mx-4 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-border">
              <div>
                <h2 className="font-semibold text-lg">Edit job: {editJob.name}</h2>
                <p className="text-xs text-muted-foreground mt-1">
                  Namespace: {editJob.owner}{editJob.template ? ` · Template: ${getJobTemplateName(editJob) ?? editJob.template}` : ''}
                </p>
              </div>
              <button onClick={closeEditModal} disabled={editSaving} className="p-1 hover:bg-accent rounded disabled:opacity-50">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto flex-1 px-6 py-5">
              {editError && (
                <div className="flex items-start gap-2 px-4 py-3 mb-4 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{editError}</span>
                </div>
              )}
              {editLoading ? (
                <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>
              ) : editTemplateData && editEntries.length > 0 ? (
                <div className="space-y-4">
                  <p className="text-sm font-medium">Update template values</p>
                  {editMissingRequired.length > 0 && (
                    <div className="flex items-start gap-2 px-4 py-3 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-medium">Required fields missing: {editMissingRequired.length}</p>
                        <p className="text-xs mt-0.5 break-all">{editMissingRequired.join(', ')}</p>
                      </div>
                    </div>
                  )}
                  {editObjectParams.length > 0 && (
                    <SingleOpenGroup
                      key={`edit-objects-${editJob.job_id}`}
                      defaultOpenId={editObjectParams.find(p => countMissingInObject(p, editValues[p.name]) > 0)?.name ?? editObjectParams[0]?.name ?? null}
                    >
                      {editObjectParams.map(p => (
                        <ObjectParamField
                          key={p.name}
                          param={p}
                          value={editValues[p.name]}
                          onChange={v => {
                            setEditValues(prev => ({ ...prev, [p.name]: v }));
                            setEditError(null);
                          }}
                        />
                      ))}
                    </SingleOpenGroup>
                  )}
                  {editScalarParams.map(p => {
                    const invalid = p.required && isEmptyValue(editValues[p.name], p);
                    return (
                      <div key={p.name} className="rounded-lg border border-border bg-card px-4 py-3">
                        <label className="block text-sm font-medium mb-1.5">
                          <code className="font-semibold">{p.name}</code>{' '}
                          {p.required && <span className="font-bold text-red-500">*</span>}
                        </label>
                        <ParamField
                          param={p}
                          value={editValues[p.name]}
                          onChange={v => {
                            setEditValues(prev => ({ ...prev, [p.name]: v }));
                            setEditError(null);
                          }}
                          invalid={invalid}
                        />
                        {p.description && <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{p.description}</p>}
                        {invalid && <p className="text-xs font-medium text-red-600 mt-1">This field is required</p>}
                      </div>
                    );
                  })}
                </div>
              ) : !editError ? (
                <p className="text-sm text-muted-foreground text-center py-8">No editable parameters found in this template schema.</p>
              ) : null}
            </div>
            <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-border">
              <button onClick={closeEditModal} disabled={editSaving} className="px-4 py-2 border border-border rounded-md text-sm hover:bg-accent disabled:opacity-50">Cancel</button>
              <button
                onClick={() => { void handleUpdate(); }}
                disabled={editLoading || editSaving || !editTemplateData || editMissingRequired.length > 0}
                className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {editSaving && <Loader2 className="w-4 h-4 animate-spin" />} Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Deploy Modal (3 steps) ── */}
      {deployOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-5xl mx-4 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            {/* Modal header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-border">
              <div>
                <h2 className="font-semibold text-lg">Deploy your job</h2>
                <div className="flex items-center gap-2 mt-1">
                  {['Template', 'System', 'Parameters'].map((label, i) => (
                    <span key={i} className={`text-xs px-2 py-0.5 rounded-full ${deployStep === i ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
                      {i + 1}. {label}
                    </span>
                  ))}
                </div>
              </div>
              <button onClick={() => setDeployOpen(false)} className="p-1 hover:bg-accent rounded"><X className="w-4 h-4" /></button>
            </div>

            <div className="overflow-y-auto flex-1 px-6 py-5">

              {/* Step 0: Select template */}
              {deployStep === 0 && (
                <div className="space-y-4">
                  <p className="text-sm font-medium">Select the template you want to deploy</p>
                  {templatesLoading ? (
                    <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-primary" /></div>
                  ) : (
                    <>
                      <div>
                        <label className="block text-xs font-medium text-muted-foreground mb-1">Category</label>
                        <select className="w-full px-3 py-2 border border-border rounded-md text-sm bg-background disabled:opacity-50"
                          value={selectedCategory} disabled={categoriesLoading}
                          onChange={e => {
                            setSelectedCategory(e.target.value);
                            setSelectedTemplate('');
                            setTemplateData(null); setParams({}); setFormValues({});
                          }}>
                          <option value="">{categoriesLoading ? 'Loading categories…' : 'Select category…'}</option>
                          {templateCategories.map(c => {
                            const count = templates.filter(t => (t.category || 'Other') === c).length;
                            return <option key={c} value={c}>{c} ({count})</option>;
                          })}
                        </select>
                        {categoriesLoading && (
                          <p className="flex items-center gap-1.5 text-xs text-muted-foreground mt-1.5" role="status" aria-live="polite">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                            Loading categories… {categoriesLoaded}/{categoriesTotal}
                          </p>
                        )}
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-muted-foreground mb-1">Template</label>
                        <select className="w-full px-3 py-2 border border-border rounded-md text-sm bg-background disabled:opacity-50"
                          value={selectedTemplate} disabled={!selectedCategory || categoriesLoading}
                          onChange={e => { if (e.target.value) loadTemplateDetails(e.target.value); }}>
                          <option value="">{selectedCategory ? 'Select template…' : 'Select a category first…'}</option>
                          {categoryTemplates.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
                        </select>
                      </div>
                    </>
                  )}
                  {templateLoading && <div className="flex justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-primary" /></div>}
                  {templateData?.metadata && !templateLoading && (
                    <div className="bg-muted rounded-lg p-4 flex gap-4 items-start">
                      {templateData.metadata.icon && (
                        <img
                          src={templateData.metadata.icon}
                          alt={templateData.metadata.name}
                          className="w-16 h-16 rounded-md object-contain shrink-0 bg-background p-1"
                          onError={e => { (e.target as HTMLImageElement).style.display = 'none'; }}
                        />
                      )}
                      <div className="space-y-1 min-w-0">
                        <p className="font-medium">{templateData.metadata.name}</p>
                        <p className="text-sm text-muted-foreground">{templateData.metadata.description}</p>
                        {templateData.metadata.version && <p className="text-xs text-muted-foreground">Version: {templateData.metadata.version}</p>}
                        {templateData.metadata.sources && (
                          <a href={templateData.metadata.sources[0]} target="_blank" rel="noopener noreferrer"
                            className="text-xs text-primary hover:underline flex items-center gap-1">
                            Docs <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Step 1: System parameters */}
              {deployStep === 1 && (
                <div className="space-y-4">
                  <p className="text-sm font-medium">Set system parameters <span className="text-muted-foreground font-normal">(from {BASE_TEMPLATE_NAME}, applied to every template)</span></p>
                  <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start">
                    <div className="space-y-3 min-w-0">
                      {baseLoading ? (
                        <div className="flex justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-primary" /></div>
                      ) : Object.keys(baseParams).length === 0 ? (
                        <p className="text-sm text-muted-foreground">No system-wide parameters found in {BASE_TEMPLATE_NAME}.</p>
                      ) : (
                        (() => {
                        const entries = Object.entries(baseParams);
                        const objectEntries = entries.filter(([, p]) => hasType(p.type, 'object') && p.properties);
                        const scalarEntries = entries.filter(([, p]) => !(hasType(p.type, 'object') && p.properties));
                        return (
                          <>
                            {objectEntries.length > 0 && (
                              <SingleOpenGroup key={`base-obj-${selectedTemplate}`} defaultOpenId={null}>
                                {objectEntries.map(([name, param]) => (
                                  <ObjectParamField
                                    key={name}
                                    param={param}
                                    value={baseValues[name]}
                                    onChange={v => setBaseValues(prev => ({ ...prev, [name]: v }))}
                                  />
                                ))}
                              </SingleOpenGroup>
                            )}
                            {scalarEntries.map(([name, param]) => (
                              <div key={name} className="rounded-lg border border-border/70 bg-card px-4 py-3">
                                <label className="mb-1.5 block text-sm font-medium">
                                  <code className="font-semibold">{name}</code>{' '}
                                  {param.required && <span className="font-bold text-red-500">*</span>}
                                </label>
                                <ParamField
                                  param={param}
                                  value={baseValues[name]}
                                  onChange={v => setBaseValues(prev => ({ ...prev, [name]: v }))}
                                  invalid={param.required && isEmptyValue(baseValues[name], param)}
                                />
                                {param.description && (
                                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{param.description}</p>
                                )}
                                {param.required && isEmptyValue(baseValues[name], param) && (
                                  <p className="mt-1 text-xs font-medium text-red-600">This field is required</p>
                                )}
                              </div>
                            ))}
                          </>
                        );
                      })()
                    )}
                    </div>
                    <NodeLabelsReference
                      labels={availableLabels}
                      onCopy={(ok, label) =>
                        showMsg(ok ? 'success' : 'error', ok ? `Copied ${label} to clipboard` : 'Failed to copy label to clipboard')
                      }
                    />
                  </div>
                </div>
              )}

              {/* Step 2: Parameters */}
              {deployStep === 2 && (
                <div className="space-y-4">
                  <p className="text-sm font-medium">Populate template values</p>
                  {templateData?.metadata?.version && (
                    <p className="text-s text-muted-foreground">Targeting template version: {templateData.metadata.version}</p>
                  )}
                  <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start">
                    <div className="space-y-4 min-w-0">
                  <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">Job name <span className="text-red-500">*</span></label>
                    <input type="text" className={`w-full px-3 py-2 border rounded-md text-sm bg-background ${!jobName.trim() ? 'border-red-500 ring-1 ring-red-500' : 'border-border'}`}
                      placeholder="my-job" value={jobName} onChange={e => setJobName(e.target.value)} />
                    {!jobName.trim() && (
                      <p className="text-xs text-red-600 mt-1">Job name is required</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input 
                      type="checkbox" 
                      id="random-suffix" 
                      checked={randomSuffix} 
                      onChange={e => setRandomSuffix(e.target.checked)} 
                      className="w-4 h-4 rounded accent-primary cursor-pointer" 
                    />
                    <label htmlFor="random-suffix" className="text-sm cursor-pointer">
                      Add random suffix to job name
                    </label>
                  </div>
                  {(missingRequired.length > 0 || missingBaseRequired.length > 0) && (
                    <div className="flex items-start gap-2 px-4 py-3 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-medium">Required fields missing: {missingRequired.length + missingBaseRequired.length}</p>
                        <p className="text-xs mt-0.5 break-all">{[...missingRequired, ...missingBaseRequired.map(m => `base.${m}`)].join(', ')}</p>
                      </div>
                    </div>
                  )}
                  {requiredParams.length > 0 && (
                    <div className="space-y-3">
                      <p className="text-xs font-semibold uppercase text-muted-foreground">Core Parameters <span className="normal-case font-normal">— fields marked <span className="text-red-500">*</span> are required</span></p>
                      {(() => {
                        const objectParams = requiredParams.filter(p => hasType(p.type, 'object') && p.properties);
                        const scalarParams = requiredParams.filter(p => !(hasType(p.type, 'object') && p.properties));
                        const defaultOpen =
                          objectParams.find(p => countMissingInObject(p, formValues[p.name]) > 0)?.name
                          ?? objectParams[0]?.name
                          ?? null;
                        return (
                          <>
                            {objectParams.length > 0 && (
                              <SingleOpenGroup key={`req-obj-${selectedTemplate}`} defaultOpenId={defaultOpen}>
                                {objectParams.map(p => (
                                  <ObjectParamField
                                    key={p.name}
                                    param={p}
                                    value={formValues[p.name]}
                                    onChange={v => setFormValues(prev => ({ ...prev, [p.name]: v }))}
                                  />
                                ))}
                              </SingleOpenGroup>
                            )}
                            {scalarParams.map(p => {
                              const invalid = p.required && isEmptyValue(formValues[p.name], p);
                              return (
                                <div key={p.name} className="rounded-lg border border-border bg-card px-4 py-3">
                                  <label className="block text-sm font-medium mb-1.5">
                                    <code className="font-semibold">{p.name}</code>{' '}
                                    <span className="font-bold text-red-500">*</span>
                                  </label>
                                  <ParamField
                                    param={p}
                                    value={formValues[p.name]}
                                    onChange={v => setFormValues(prev => ({ ...prev, [p.name]: v }))}
                                    invalid={invalid}
                                  />
                                  {p.description && (
                                    <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{p.description}</p>
                                  )}
                                  {invalid && (
                                    <p className="text-xs font-medium text-red-600 mt-1">This field is required</p>
                                  )}
                                </div>
                              );
                            })}
                          </>
                        );
                      })()}
                    </div>
                  )}
                  {optionalParams.length > 0 && (
                    <details className="overflow-hidden rounded-lg border border-border" open={false}>
                      <summary className="cursor-pointer bg-muted/40 px-4 py-2.5 text-sm font-semibold hover:bg-muted/70">
                        Optional parameters
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          {optionalParams.length} optional
                        </span>
                      </summary>
                      <div className="space-y-3 px-4 py-4">
                        {(() => {
                          const objectParams = optionalParams.filter(p => hasType(p.type, 'object') && p.properties);
                          const scalarParams = optionalParams.filter(p => !(hasType(p.type, 'object') && p.properties));
                          return (
                            <>
                              {objectParams.length > 0 && (
                                <SingleOpenGroup key={`opt-obj-${selectedTemplate}`} defaultOpenId={null}>
                                  {objectParams.map(p => (
                                    <ObjectParamField
                                      key={p.name}
                                      param={p}
                                      value={formValues[p.name]}
                                      onChange={v => setFormValues(prev => ({ ...prev, [p.name]: v }))}
                                    />
                                  ))}
                                </SingleOpenGroup>
                              )}
                              {scalarParams.map(p => (
                                <div key={p.name} className="rounded-lg border border-border/70 bg-card px-4 py-3">
                                  <label className="mb-1.5 block text-sm font-medium">
                                    <code className="font-semibold">{p.name}</code>
                                  </label>
                                  <ParamField
                                    param={p}
                                    value={formValues[p.name]}
                                    onChange={v => setFormValues(prev => ({ ...prev, [p.name]: v }))}
                                  />
                                  {p.description && (
                                    <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{p.description}</p>
                                  )}
                                </div>
                              ))}
                            </>
                          );
                        })()}
                      </div>
                    </details>
                  )}
                    </div>
                    <PoolEndpointsReference
                      onCopy={(ok, label) =>
                        showMsg(ok ? 'success' : 'error', ok ? `Copied ${label} endpoint to clipboard` : 'Failed to copy endpoint to clipboard')
                      }
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Modal footer nav */}
            <div className="flex items-center justify-between px-6 py-4 border-t border-border">
              <button onClick={() => setDeployOpen(false)} className="px-4 py-2 border border-border rounded-md text-sm hover:bg-accent">Cancel</button>
              <div className="flex gap-2">
                {deployStep > 0 && (
                  <button onClick={() => setDeployStep(s => s - 1)} className="flex items-center gap-1 px-4 py-2 border border-border rounded-md text-sm hover:bg-accent">
                    <ChevronLeft className="w-4 h-4" /> Previous
                  </button>
                )}
                {deployStep < 2 ? (
                  <button onClick={() => setDeployStep(s => s + 1)} disabled={deployStep === 0 && !selectedTemplate}
                    className="flex items-center gap-1 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50">
                    Next <ChevronRight className="w-4 h-4" />
                  </button>
                ) : (
                  <button onClick={handleDeploy} disabled={!canDeploy || deploying}
                    title={!canDeploy ? `Fill all required fields: ${[...missingRequired, ...missingBaseRequired.map(m => `base.${m}`)].join(', ') || 'job name'}` : 'Deploy job'}
                    className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed">
                    {deploying && <Loader2 className="w-4 h-4 animate-spin" />} Deploy
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Logs Modal ── */}
      {logsJob && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setLogsJob(null)}>
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-4xl mx-4 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-border">
              <div className="flex items-center gap-3">
                <h2 className="font-semibold">Job: {logsJob.name}</h2>
                {statusBadge(logsJob.status, logsJob.suspended)}
              </div>
              <div className="flex items-center gap-2">
                {logsTab === 'logs' && (
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                      <input type="checkbox" checked={followLogs} onChange={e => setFollowLogs(e.target.checked)}
                        className="w-3.5 h-3.5" />
                      Follow
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                      <input type="checkbox" checked={autoScrollLogs} onChange={e => setAutoScrollLogs(e.target.checked)}
                        className="w-3.5 h-3.5" />
                      Auto-scroll
                    </label>
                    <button onClick={refreshLogs} className="p-1.5 hover:bg-accent rounded" title={followLogs ? 'Restart stream' : 'Refresh logs'}>
                      <RefreshCw className={`w-4 h-4 ${logsLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                )}
                <button onClick={() => setLogsJob(null)} className="p-1 hover:bg-accent rounded"><X className="w-4 h-4" /></button>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex border-b border-border px-6">
              {(['job', 'status', 'logs'] as const).map(tab => (
                <button key={tab} onClick={() => setLogsTab(tab)}
                  className={`px-4 py-2 text-sm font-medium capitalize border-b-2 -mb-px transition-colors ${logsTab === tab ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
                  {tab}
                </button>
              ))}
            </div>

            <div ref={logsScrollRef} className="overflow-y-auto flex-1 p-6">
              {logsTab === 'job' && (
                <pre className="text-xs font-mono bg-muted p-4 rounded-lg whitespace-pre-wrap break-all">{jobMeta}</pre>
              )}
              {logsTab === 'status' && (
                <pre className="text-xs font-mono bg-muted p-4 rounded-lg whitespace-pre-wrap break-all">{jobStatus}</pre>
              )}
              {logsTab === 'logs' && (
                Object.keys(jobLogs).length === 0 ? (
                  logsLoading ? (
                    <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>
                  ) : (
                    <p className="text-sm text-muted-foreground text-center py-8">No logs available</p>
                  )
                ) : (
                  <div className="space-y-4">
                    {Object.entries(jobLogs).map(([pod, logs]) => (
                      <div key={pod}>
                        <p className="text-xs font-semibold text-muted-foreground mb-1">Pod: {pod}</p>
                        <pre
                          ref={el => { if (el) podLogRefs.current.set(pod, el); else podLogRefs.current.delete(pod); }}
                          className="text-xs font-mono bg-muted p-4 rounded-lg whitespace-pre-wrap break-all max-h-80 overflow-y-auto">{logs}</pre>
                      </div>
                    ))}
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Bulk Delete Confirmation ── */}
      {bulkDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setBulkDeleteConfirm(false)}>
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-md mx-4 p-6" onClick={e => e.stopPropagation()}>
            <h2 className="font-semibold text-lg mb-2">Delete jobs</h2>
            <p className="text-sm text-muted-foreground mb-6">
              Are you sure you want to delete <span className="font-medium text-foreground">{selectedIds.size}</span> selected job(s)? This cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setBulkDeleteConfirm(false)} className="px-4 py-2 border border-border rounded-md text-sm hover:bg-accent">Cancel</button>
              <button onClick={handleBulkDelete} disabled={bulkDeleting}
                className="flex items-center gap-2 px-4 py-2 bg-red-600 text-white rounded-md text-sm font-medium hover:bg-red-700 disabled:opacity-50">
                {bulkDeleting && <Loader2 className="w-4 h-4 animate-spin" />} Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Service Logs Modal ── */}
      {serviceLogsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setServiceLogsOpen(false)}>
          <div className="bg-card border border-border rounded-lg shadow-xl w-full max-w-4xl mx-4 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-border">
              <h2 className="font-semibold">Kalavai API service logs</h2>
              <div className="flex items-center gap-2">
                <label className="text-xs text-muted-foreground">Lines:</label>
                <input type="number" value={serviceLogTail}
                  onChange={e => setServiceLogTail(Number(e.target.value))}
                  className="w-20 px-2 py-1 border border-border rounded text-xs bg-background" />
                <button onClick={loadServiceLogs} className="p-1.5 hover:bg-accent rounded" title="Refresh">
                  <RefreshCw className={`w-4 h-4 ${serviceLogsLoading ? 'animate-spin' : ''}`} />
                </button>
                <button onClick={() => setServiceLogsOpen(false)} className="p-1 hover:bg-accent rounded">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="overflow-y-auto flex-1 p-6">
              {serviceLogsLoading ? (
                <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>
              ) : (
                <pre className="text-xs font-mono bg-muted p-4 rounded-lg whitespace-pre-wrap break-all">{serviceLogs || 'No logs available'}</pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function JobsPage() {
  const { isLoggedIn, isLoading } = useAuthStore();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!isLoggedIn) {
    return <LoginForm />;
  }

  return (
    <AppLayout>
      <JobsContent />
    </AppLayout>
  );
}
