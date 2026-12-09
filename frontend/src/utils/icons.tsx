import { useEffect, useState } from 'react';
import { Box, type LucideIcon } from 'lucide-react';

/**
 * Dynamic Lucide icon lookup by name (plugin navigation items name their icon
 * as a string in the plugin manifest).
 *
 * THE FULL ICON SET LOADS ON DEMAND (E1191, S-PERF-EDGE). Lucide's `icons`
 * object holds every icon the library has, about 940 kB of the old 3.1 MB main
 * chunk, because a lookup by name defeats tree-shaking. It is now fetched the
 * first time a named icon is rendered (only plugin navigation items do), in
 * its own chunk; until it arrives the generic Box icon stands in, which is also
 * the fallback for a name Lucide does not know.
 */
type IconMap = Record<string, LucideIcon>;

let iconMap: IconMap | null = null;
let iconMapLoad: Promise<IconMap> | null = null;

export function loadIconMap(): Promise<IconMap> {
  if (!iconMapLoad) {
    iconMapLoad = import('lucide-react').then((module) => {
      iconMap = module.icons as unknown as IconMap;
      return iconMap;
    });
    // A failed fetch leaves the fallback icon in place and allows a later retry.
    iconMapLoad.catch(() => { iconMapLoad = null; });
  }
  return iconMapLoad;
}

/**
 * Converts a string icon name (e.g. "book", "arrow-left", "Settings") to its
 * Lucide component: kebab-case or lowercase becomes PascalCase, an exact
 * PascalCase name also matches. Returns Box when the name is unknown or the
 * icon set has not loaded yet.
 */
export function getIconByName(iconName: string, icons: IconMap | null = iconMap): LucideIcon {
  if (!icons) return Box;
  const pascalCase = iconName
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join('');
  return icons[pascalCase] ?? icons[iconName] ?? Box;
}

/**
 * Render a dynamic Lucide icon by name
 */
export function DynamicIcon({
  name,
  size = 18,
  className = ''
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const [icons, setIcons] = useState<IconMap | null>(iconMap);
  useEffect(() => {
    if (icons) return;
    let cancelled = false;
    loadIconMap().then((loaded) => { if (!cancelled) setIcons(loaded); }, () => {});
    return () => { cancelled = true; };
  }, [icons]);
  const IconComponent = getIconByName(name, icons);
  return <IconComponent size={size} className={className} />;
}
