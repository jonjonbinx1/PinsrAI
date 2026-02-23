/**
 * skillUiSchema.ts — Declarative UI schema types for the skill UI extension system.
 *
 * Skills may declare a `ui` section in their YAML frontmatter describing:
 *   - Config fields (text, secret, number, boolean, dropdown, array, object,
 *     directory picker, file picker)
 *   - Link buttons (open external URL)
 *   - Action buttons (invoke a harness-registered handler — NO renderer code execution)
 *
 * The harness owns all rendering. Skills CANNOT inject JS, React, HTML, CSS, or
 * remote content. All elements are rendered exclusively by the harness.
 */

// ─── Field Types ──────────────────────────────────────────────────────────────

export type UiFieldType =
  | 'text'
  | 'secret'
  | 'number'
  | 'boolean'
  | 'dropdown'
  | 'array'
  | 'object'
  | 'directory'
  | 'file'
  | 'link'
  | 'action';

// ─── Base ─────────────────────────────────────────────────────────────────────

interface UiFieldBase {
  /** Unique key within the skill's config namespace */
  key: string;
  /** Human-readable label shown in the UI */
  label: string;
  /** Optional description shown as helper text */
  description?: string;
  /** Whether the field must have a value */
  required?: boolean;
  /** Default value applied when the field has no stored value */
  default?: unknown;
}

// ─── Concrete Field Definitions ───────────────────────────────────────────────

export interface UiTextField extends UiFieldBase {
  type: 'text';
  placeholder?: string;
}

export interface UiSecretField extends UiFieldBase {
  type: 'secret';
  placeholder?: string;
}

export interface UiNumberField extends UiFieldBase {
  type: 'number';
  min?: number;
  max?: number;
  step?: number;
}

export interface UiBooleanField extends UiFieldBase {
  type: 'boolean';
}

export interface UiDropdownOption {
  label: string;
  value: string;
}

export interface UiDropdownField extends UiFieldBase {
  type: 'dropdown';
  options: UiDropdownOption[];
}

export interface UiArrayField extends UiFieldBase {
  type: 'array';
  /** Element type — used for per-item validation */
  itemType?: 'text' | 'number' | 'file' | 'directory';
  placeholder?: string;
}

export interface UiObjectField extends UiFieldBase {
  type: 'object';
  /** Nested fields within the object */
  fields: UiField[];
}

export interface UiDirectoryField extends UiFieldBase {
  type: 'directory';
  placeholder?: string;
}

export interface UiFileField extends UiFieldBase {
  type: 'file';
  /** Comma-separated accepted MIME types or extensions, e.g. ".json,.yaml" */
  accept?: string;
  placeholder?: string;
}

/**
 * A link button opens an external URL in the default browser.
 * `key` is still required for schema identity but not stored in config.
 */
export interface UiLinkButton extends UiFieldBase {
  type: 'link';
  /** Absolute HTTPS URL to open */
  url: string;
}

/**
 * An action button invokes a harness-registered handler identified by `actionId`.
 * Skills CANNOT define the implementation — only declare that a button should exist.
 * The harness maps `actionId` → handler function.
 */
export interface UiActionButton extends UiFieldBase {
  type: 'action';
  /** Matches a key registered in the UiActionRegistry */
  actionId: string;
}

/** Union of all concrete field types */
export type UiField =
  | UiTextField
  | UiSecretField
  | UiNumberField
  | UiBooleanField
  | UiDropdownField
  | UiArrayField
  | UiObjectField
  | UiDirectoryField
  | UiFileField
  | UiLinkButton
  | UiActionButton;

// ─── Schema Root ──────────────────────────────────────────────────────────────

export interface SkillUiSchema {
  /** Ordered list of UI fields/buttons to render */
  fields: UiField[];
}

// ─── Validation ───────────────────────────────────────────────────────────────

const VALID_TYPES = new Set<string>([
  'text', 'secret', 'number', 'boolean', 'dropdown',
  'array', 'object', 'directory', 'file', 'link', 'action',
]);

/**
 * Parse and validate a raw `ui` object from skill frontmatter.
 * Returns a `SkillUiSchema` on success or an array of error strings.
 */
export function parseUiSchema(
  raw: unknown,
): { schema: SkillUiSchema; errors: string[] } {
  const errors: string[] = [];

  if (raw === null || raw === undefined) {
    return { schema: { fields: [] }, errors: [] };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('`ui` must be an object with a `fields` array');
    return { schema: { fields: [] }, errors };
  }

  const rawObj = raw as Record<string, unknown>;

  if (!Array.isArray(rawObj.fields)) {
    errors.push('`ui.fields` must be an array');
    return { schema: { fields: [] }, errors };
  }

  const fields: UiField[] = [];

  for (let i = 0; i < rawObj.fields.length; i++) {
    const f = rawObj.fields[i] as Record<string, unknown>;
    const idx = `ui.fields[${i}]`;

    if (typeof f !== 'object' || f === null) {
      errors.push(`${idx}: must be an object`);
      continue;
    }

    const type = f.type as string;
    const key = f.key as string;
    const label = f.label as string;

    if (!type || !VALID_TYPES.has(type)) {
      errors.push(`${idx}: unknown or missing type "${type}"`);
      continue;
    }
    if (!key || typeof key !== 'string') {
      errors.push(`${idx}: missing or invalid "key"`);
      continue;
    }
    if (!label || typeof label !== 'string') {
      errors.push(`${idx}: missing or invalid "label"`);
      continue;
    }

    // Type-specific validation
    if (type === 'dropdown') {
      if (!Array.isArray(f.options) || f.options.length === 0) {
        errors.push(`${idx}: "dropdown" field must have a non-empty "options" array`);
        continue;
      }
      for (let j = 0; j < (f.options as any[]).length; j++) {
        const opt = (f.options as any[])[j];
        if (typeof opt !== 'object' || !opt.label || !opt.value) {
          errors.push(`${idx}.options[${j}]: each option must have "label" and "value"`);
        }
      }
    }

    if (type === 'link') {
      if (!f.url || typeof f.url !== 'string') {
        errors.push(`${idx}: "link" field must have a "url" (string)`);
        continue;
      }
      // Reject non-HTTPS or data URIs — safety guard
      if (!/^https:\/\//i.test(f.url as string)) {
        errors.push(`${idx}: "link" url must begin with https://`);
        continue;
      }
    }

    if (type === 'action') {
      if (!f.actionId || typeof f.actionId !== 'string') {
        errors.push(`${idx}: "action" field must have an "actionId" (string)`);
        continue;
      }
    }

    if (type === 'object') {
      if (!Array.isArray(f.fields)) {
        errors.push(`${idx}: "object" field must have a nested "fields" array`);
        continue;
      }
    }

    // Build field (no untrusted code paths — only plain data)
    fields.push(f as unknown as UiField);
  }

  return { schema: { fields }, errors };
}

// ─── Runtime Value Validation ─────────────────────────────────────────────────

/**
 * Validate a config values map against a SkillUiSchema.
 * Returns a map of { key → error message } for any invalid values.
 * Non-config fields (link, action) are skipped.
 */
export function validateUiConfig(
  schema: SkillUiSchema,
  values: Record<string, unknown>,
): Record<string, string> {
  const errors: Record<string, string> = {};

  for (const field of schema.fields) {
    if (field.type === 'link' || field.type === 'action') continue;

    const value = values[field.key];
    const missing = value === undefined || value === null || value === '';

    if (field.required && missing) {
      errors[field.key] = `"${field.label}" is required`;
      continue;
    }

    if (missing) continue; // optional, no value — OK

    switch (field.type) {
      case 'number': {
        const n = Number(value);
        if (isNaN(n)) {
          errors[field.key] = `"${field.label}" must be a number`;
          break;
        }
        const nf = field as UiNumberField;
        if (nf.min !== undefined && n < nf.min) {
          errors[field.key] = `"${field.label}" must be ≥ ${nf.min}`;
        } else if (nf.max !== undefined && n > nf.max) {
          errors[field.key] = `"${field.label}" must be ≤ ${nf.max}`;
        }
        break;
      }
      case 'boolean': {
        if (typeof value !== 'boolean') {
          errors[field.key] = `"${field.label}" must be a boolean`;
        }
        break;
      }
      case 'dropdown': {
        const df = field as UiDropdownField;
        const valid = df.options.some((o) => o.value === value);
        if (!valid) {
          errors[field.key] = `"${field.label}" must be one of: ${df.options.map((o) => o.value).join(', ')}`;
        }
        break;
      }
      case 'array': {
        if (!Array.isArray(value)) {
          errors[field.key] = `"${field.label}" must be an array`;
        }
        break;
      }
      case 'object': {
        if (typeof value !== 'object' || Array.isArray(value)) {
          errors[field.key] = `"${field.label}" must be an object`;
        }
        break;
      }
      default:
        // text, secret, directory, file — accept any string
        if (typeof value !== 'string') {
          errors[field.key] = `"${field.label}" must be a string`;
        }
    }
  }

  return errors;
}
