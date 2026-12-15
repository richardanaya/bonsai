# Bonsai

An interactive, photorealistic 3D **Japanese Maple (*Acer palmatum*)** bonsai cultivation, annealed copper wiring, seasonal growth, and pruning simulator — resting on a weathered cedar table outside beside painted clapboard house siding.

## Features

- **Photorealistic Materials & Outdoor Lighting**: Physically based ACES Filmic rendering with procedural HDRI sky IBL reflections, real-time soft PCF shadows, Nano Banana 3 photographic PBR textures (with derived tangent-space normal & roughness maps) for mature Japanese Maple bark, unglazed Tokoname stoneware clay, weathered cedar table planks, Akadama/lava/pumice soil substrate, velvety cushion moss, and dual-season RGBA Japanese Maple (*Acer palmatum*) leaf sprays.
- **Annealed Copper Wire Wrapping & 3D Shaping**:
  - Wrap branches and trunk segments with realistic 3D helical annealed copper wire (`1.0 mm`, `1.8 mm`, or `2.8 mm` gauge) hugging the curved bark spline at authentic ~48° bonsai pitch.
  - Grab and bend any wired branch directly in 3D space.
  - **Botanical Lignification (Wood-Setting)**: As your bonsai grows through Spring and Summer, bent shapes gradually set permanently into the wood (`Wood Set %`). Removing copper wire early allows realistic elastic spring-back; leaving wire on too long while the limb thickens triggers a wire-bite warning; copper wire naturally patinates outdoors from bright annealed copper to weathered bronze.
- **3D Forged Japanese *Hasami* Trimming Shears**:
  - Traditional blackened high-carbon steel butterfly shears with honed silver cutting bevels and a brass pivot rivet rest on the cedar table and lift into 3D space to track hovered branches when trimming.
  - Clicking animates a crisp snip, drops a tumbling branch clipping onto the wood planks, leaves a pale sapwood cut scar that calluses over time, and stimulates authentic hormonal back-budding on nearby nodes.
- **Four Seasons & Continuous Biological Growth**:
  - Watch your bonsai in **1× Real Time** as a daily companion or fast-forward (`1h/s`, `1d/s`, `1w/s`, `1m/s`) — or jump directly to **Spring**, **Summer**, **Autumn**, or **Winter**.
  - Spring bud-break & shoot elongation, Summer deep emerald canopy pads, staggered Autumn crimson/vermilion *momiji* transformation with drifting 3D fallen leaves settling onto the cedar table, and Winter bare calligraphic silhouette with frost and dormant buds.
  - Leonardo da Vinci pipe-model radial thickening naturally builds trunk girth and taper over simulated years.
- **Persistent Daily Companion (`localStorage`)**:
  - Automatically saves your entire branch graph, copper coils, wood-set progress, soil moisture, and timestamp to `localStorage` and catches up real-world elapsed time when you return each day.
  - Includes Undo (`Ctrl+Z`), JSON backup export/import, and watering with dynamic wet-Akadama soil darkening.

## Getting Started

```bash
# Install dependencies (Bun or npm)
bun install

# Run local dev server
bun run dev

# Typecheck & production build
bun run build
```

## Controls

- **`1` Inspect**: Orbit & zoom camera freely; click any branch to inspect diameter, wire age, and wood-set progress.
- **`2` Copper Wire**: Choose wire gauge (`1.0 mm`, `1.8 mm`, `2.8 mm`) and click any branch to wrap annealed copper coils.
- **`3` Bend**: Click and drag any wired branch in 3D to sculpt its curve.
- **`4` Unwire**: Click a wired branch to snip off its copper wire.
- **`5` Trim Shears**: Hover a branch to position the 3D Japanese *Hasami* shears and click to prune.
- **`6` Water**: Click the pot or Akadama soil to water your bonsai.
- **`Ctrl+Z`**: Undo last edit.
