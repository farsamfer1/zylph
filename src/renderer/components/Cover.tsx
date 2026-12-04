import { artMediaUrl } from "../../shared/media";
import { fallbackArtSeed, fallbackCover } from "../art/fallbackArt";

/**
 * The one way album art is rendered: extracted artwork when the
 * index has it, otherwise the deterministic duotone cover for that album/track. Never an empty
 * grey square — a library with no embedded art still reads as a designed shelf.
 */
export function Cover({
  artId,
  seedId,
  className,
  alt = "",
  loading,
}: {
  artId: number | null | undefined;
  seedId: number;
  className?: string;
  alt?: string;
  loading?: "lazy" | "eager";
}) {
  const src = artId !== null && artId !== undefined
    ? artMediaUrl(artId)
    : fallbackCover(fallbackArtSeed(seedId));
  return <img className={className} src={src} alt={alt} loading={loading} draggable={false} />;
}
