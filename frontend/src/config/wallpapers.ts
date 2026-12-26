export interface BuiltInWallpaper {
  id: string;
  name: string;
  tone: 'dark' | 'light';
  src?: string;
  cssBackground: string;
}

export const BUILT_IN_WALLPAPERS: BuiltInWallpaper[] = [
  {
    id: 'obsidian',
    name: 'Obsidian Monolith',
    tone: 'dark',
    src: '/src/assets/images/wallpaper_monolith_obsidian_1796896584750.jpg',
    cssBackground: 'radial-gradient(circle at 30% 25%, #27272a 0%, #09090b 75%)',
  },
  {
    id: 'alabaster',
    name: 'Alabaster Gallery',
    tone: 'light',
    src: '/src/assets/images/wallpaper_monolith_alabaster_1796896586082.jpg',
    cssBackground: 'radial-gradient(circle at 70% 20%, #ffffff 0%, #e4e4e7 80%)',
  },
  {
    id: 'strata',
    name: 'Basalt Strata',
    tone: 'dark',
    src: '/src/assets/images/wallpaper_monolith_strata_1796896584999.jpg',
    cssBackground: 'linear-gradient(160deg, #3f3f46 0%, #18181b 55%, #09090b 100%)',
  },
  {
    id: 'noir',
    name: 'Pure Graphite',
    tone: 'dark',
    cssBackground: 'radial-gradient(ellipse at 50% 0%, #27272a 0%, #111113 48%, #09090b 100%)',
  },
  {
    id: 'paper',
    name: 'Studio Chalk',
    tone: 'light',
    cssBackground: 'radial-gradient(ellipse at 50% 0%, #ffffff 0%, #f4f4f5 55%, #e4e4e7 100%)',
  },
];

export function resolveWallpaper(wallpaperId: string): {
  src?: string;
  cssBackground: string;
  tone: 'dark' | 'light';
} {
  if (wallpaperId.startsWith('/api/')) {
    return {
      src: wallpaperId,
      cssBackground: 'radial-gradient(circle at center, #27272a 0%, #09090b 100%)',
      tone: 'dark',
    };
  }
  const found = BUILT_IN_WALLPAPERS.find((w) => w.id === wallpaperId) || BUILT_IN_WALLPAPERS[0];
  return {
    src: found.src,
    cssBackground: found.cssBackground,
    tone: found.tone,
  };
}
