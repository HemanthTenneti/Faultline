/** Faultline's colours are named after minerals, and its picture is rock layers with a fault through them. */
export type Palette = typeof LIGHT;

const LIGHT = {
  ground: '#ffffff',
  surface: '#eef4f0',
  ink: '#13241f',
  quiet: '#4b6159',
  line: '#c3d3cb',
  /** Borders of fields, which must stand out from the ground. */
  edge: '#6f877d',
  /** Malachite */
  brand: '#0b5d4b',
  'brand-hover': '#073d32',
  'on-brand': '#ffffff',
  /** Sulphur */
  seam: '#f4d23c',
  deep: '#073d32',
  bed1: '#0b5d4b',
  bed2: '#12785f',
  bed3: '#2c9a7b',
  bed4: '#86c9ad',
  /** Cinnabar */
  high: '#c0261a',
  /** Ochre */
  medium: '#9a4d00',
  /** Azurite */
  low: '#1d5bb0',
  /** Amethyst */
  review: '#7637a0',
};
const DARK: Palette = {
  ground: '#0c2b24',
  surface: '#123a31',
  ink: '#e9f4ee',
  quiet: '#a9c7bb',
  line: '#2d5d50',
  edge: '#7ba596',
  brand: '#f4d23c',
  'brand-hover': '#ffe472',
  'on-brand': '#13241f',
  seam: '#f4d23c',
  deep: '#06201a',
  bed1: '#1c7d66',
  bed2: '#22947a',
  bed3: '#35ad8e',
  bed4: '#9bd8bf',
  high: '#ff9384',
  medium: '#ffb35c',
  low: '#8fbcff',
  review: '#d7adf5',
};
/** The deep green block that carries a result, in both themes. */
const DEEP: Palette = { ...DARK, ground: '#073d32', surface: '#0d4a3d', quiet: '#aed2c4', line: '#3b6d60', deep: '#073d32', bed1: '#5fbf9f', bed2: '#7fd0b3', bed3: '#46a888' };

export const PALETTES = { light: LIGHT, dark: DARK, deep: DEEP };

const declare = (palette: Palette) => Object.entries(palette).map(([name, value]) => `--${name}:${value}`).join(';');
/** The colours as CSS variables. `.deep` switches a block to the deep green set. */
export const tokens = (): string => `:root{${declare(LIGHT)};color-scheme:light}
@media (prefers-color-scheme:dark){:root{${declare(DARK)};color-scheme:dark}}
.deep{${declare({ ...DEEP })};color-scheme:dark}
@media (prefers-color-scheme:dark){.deep{--ground:${DARK.deep};--deep:${DARK.deep}}}
`;

/** Three layers, broken by a fault. The right side has slipped. */
export const MARK: { d: string; fill: keyof Palette }[] = [
  { d: 'M1 3h15.6l-2 6H1z', fill: 'bed1' },
  { d: 'M1 11h12.9l-2 6H1z', fill: 'seam' },
  { d: 'M1 19h10.2l-2 6H1z', fill: 'bed3' },
  { d: 'M18.7 7H31v6H16.7z', fill: 'bed1' },
  { d: 'M16 15h15v6H14z', fill: 'seam' },
  { d: 'M13.3 23H31v6H11.3z', fill: 'bed3' },
];
