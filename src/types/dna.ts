/**
 * Ecuadorian Architecture (EA) — Living Research DNA Network Schema
 * Inspired by Connected Papers + OverHolland editorial methodology.
 */

export interface DnaGeneDef {
  id: string;
  label: string;
  family: 'recursos' | 'memoria' | 'proceso';
}

export const DNA_GENES_GLOSSARY: DnaGeneDef[] = [
  // 1. Recursos y Fractura
  { id: 'tierra-adobe', label: 'Tierra y adobe', family: 'recursos' },
  { id: 'madera-local', label: 'Madera local', family: 'recursos' },
  { id: 'guadua-fibras', label: 'Guadúa / fibras', family: 'recursos' },
  { id: 'piedra-cal', label: 'Piedra y cal', family: 'recursos' },
  { id: 'preexistencia-natural', label: 'Preexistencia natural', family: 'recursos' },
  { id: 'bioclima-pasivo', label: 'Bioclima pasivo', family: 'recursos' },

  // 2. Memoria y Territorio
  { id: 'relectura-patrimonial', label: 'Relectura patrimonial', family: 'memoria' },
  { id: 'matriz-andina', label: 'Matriz / memoria andina', family: 'memoria' },
  { id: 'activar-no-lugar', label: 'Activar no-lugar', family: 'memoria' },
  { id: 'espacio-ritual', label: 'Espacio ritual / sagrado', family: 'memoria' },
  { id: 'borde-hidrico', label: 'Agua y borde hídrico', family: 'memoria' },
  { id: 'contexto-rural', label: 'Arraigo rural', family: 'memoria' },

  // 3. Oficio y Proceso
  { id: 'maestro-constructor', label: 'Oficio de maestro', family: 'proceso' },
  { id: 'prototipado-1-1', label: 'Prototipado 1:1', family: 'proceso' },
  { id: 'minga-comunitaria', label: 'Minga / comunidad', family: 'proceso' },
  { id: 'desaprender-plaza', label: 'Desaprender la plaza', family: 'proceso' },
  { id: 'rechazo-efimero', label: 'Rechazo a lo efímero', family: 'proceso' },
  { id: 'autogestion', label: 'Autogestión / escasez', family: 'proceso' },
];

export interface DnaSeedNode {
  id: string;
  shortLabel: string;
  title: string;
  year: number;
  territory: string;
  studio?: string;
  summary: string;
  genes?: string[];
}

export type DnaLinkKind = 'herencia' | 'correccion' | 'afinidad' | 'hipotesis';
export type DnaLinkSource = 'Autor' | 'Campo' | 'Red' | 'Hipótesis';

export interface DnaLink {
  id: string;
  fromId: string;
  toId: string;
  kind: DnaLinkKind;
  source: DnaLinkSource;
  reason: string;
  status: 'approved' | 'pending';
  proposedBy?: string;
  createdAt: string;
}

export interface DnaStore {
  projectGenes: Record<string, string[]>;
  seeds: DnaSeedNode[];
  links: DnaLink[];
}

export const EMPTY_DNA_STORE: DnaStore = {
  projectGenes: {},
  seeds: [],
  links: [],
};
