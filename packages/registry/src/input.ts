/**
 * Validating a publish request before any store writes it.
 *
 * Shared by every adapter so "invalid definition" means the same thing — and
 * the same HTTP status — whichever store is configured.
 */
import { parseAssemblyDefinition, type AssemblyDefinition } from '@twinkit/protocol';

import { RegistryError, type PublishInput } from './types.js';

export interface ValidPublish {
  definition: AssemblyDefinition;
  note?: string;
}

export function validatePublish(input: PublishInput): ValidPublish {
  let definition: AssemblyDefinition;
  try {
    definition = parseAssemblyDefinition(input.definition);
  } catch (error) {
    throw new RegistryError('invalid', (error as Error).message);
  }

  if (definition.nodes.length === 0) {
    // A published assembly with no parts is almost always a mistake: the editor
    // exports it, but nothing can mount it. Refuse at the boundary.
    throw new RegistryError('invalid', 'Definition has no nodes; publish an assembly with at least one part.');
  }

  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new RegistryError('invalid', 'Note must be a string.');
  }

  return {
    definition,
    ...(input.note ? { note: input.note } : {}),
  };
}

/** `assemblyId@version`, for messages and conflict details. */
export function label(assemblyId: string, version: string): string {
  return `${assemblyId}@${version}`;
}
