# To do

## Tack penalty

Lose a fixed time (for example 30 s) on every tack or gybe, so that the
router avoids needless tacking. Until 0.1.0-beta.5 it was a vessel
setting (`vessel.tackPenalty`, and `vessel.tack_penalty_s` in a route
request) that nothing in the router used; it was removed. Needs: a tack
or gybe detected between consecutive legs in the leg simulation
(`src/engine/legsim.ts`) and the isochrone propagation
(`src/engine/propagator.ts`), the setting and route-request field back,
and a test on brain comparing routes with and without it.

## Bearing correctness in the webapp

`public/rp-plan.js` (`_drawRouteLegs`) sets each route point's `outgoing_cog`
with `atan2(dx, dy)` on OpenLayers map coordinates. That is a correct
(rhumb-line) bearing only if those coordinates are Web Mercator
(EPSG:3857, conformal). If they are lon/lat degrees, it is the
flat-earth bearing that kristianwiklund/signalk-weather-routing PR #387
fixes there: east–west differences not scaled by cos(latitude), about
45° instead of 27° for a 1°N 1°E step at 60°N. Needs: confirm the map
projection the points use; if it is not EPSG:3857, use a geodesic
bearing (as `haversineBearing` in `src/geo/geodesy.ts`), and add a test
at high latitude. Also check any other place the webapp computes a
bearing or angular gap from coordinates.

## RTOFS in the tile builders: read the cells a tile needs

Every tile builder (`src/plugin/prebuild.ts`) decodes every RTOFS product in
use whole from the GRIB cache and keeps it for its life
(`adoptCurrentsRef` → `rtofsFromCache(ref, null)`,
`src/plugin/worker/currents.ts`, `src/currents/fromcache.ts`), though it
builds tiles near the boat or the view only. The chart-mesh leg reads it
the same way. Nothing is retained: a builder exits when its walk ends and
gives everything back, and Signal K does not move. The cost is the peak
while a walk runs. Brain, 2026-10-26, west_atl and samoa, 72 h at 3 h:
each builder peaked at about 350 MB (two builders, about 700 MB; reaching
300 MB within 6 s of its start); the two products alone in their own
process went from 47 MB to 304 MB loading and 190 MB after a GC, for 84 MB
of values (46 + 38 MB). Proposed (design not written yet): the data worker
writes the decoded RTOFS steps to disk once, as it writes the decoded
forecast, and the builders and the mesh leg read the cells a tile or leg
needs from it. Measure a walk's builder peak before and after.

## Chart mesh: water with no charted depth

A route may use a mesh triangle whose depth is unknown (−999): the depth
test only blocks a triangle that has a depth below the boat's
(`blockedTriangles` in `src/engine/mesh/route.ts`, `blockedKind` in
`src/engine/mesh/check.ts`). A hazard, mark or structure flag still blocks
it, and the route result reports the metres run over unknown depth per leg
(`unknownDepthM`, `check.ts`). Owner, 2026-11-18: leave it as it is.
Reversed 2026-11-21 ([decisions.md](decisions.md)): inside the US chart
mesh a route is not to cross water with no charted depth. Not built; what
is owed is under "Needs" below.

Why it was left on 2026-11-18: "no depth" is at least three different things and the mesh
files do not say which. Chart data of 01CGD (2026-09-07), six positions:

1. A coarser chart has the depth, but the mesh build reads the detailed
   charts only (42.6382, −69.7644: coastal chart 237.7–256 m; 40.3798,
   −72.0945: coastal chart 54.8–64 m).
2. No chart has any data (42.6307, −67.3709).
3. The detailed chart marks the water unsurveyed (41.6202, −69.9608 and
   42.7622, −71.0986).

CAUTION, same day: case 1's explanation is not established. The mesh on
brain holds charted depths in 74 tiles of District 1 that lie outside every
detailed-chart coverage outline of the local chart data used above (which
is not the chart that mesh was built from). Until the chart file the mesh
was built from is examined, read case 1 as "seen at two positions", not as
how the build works. Details in the mesh build's TODO.

Blocking all of it closes open sea; allowing all of it leaves unsurveyed
water at the shore open. The plugin's own rule, for a version 1 mesh only,
separates a whole tile in which every triangle has no depth
(`scanNoChartTiles`, `src/engine/mesh/store.ts`): such a tile is left out
of the mesh. A version 2 mesh holds charted water only, and no such tile
is looked for in it (`MESH_FORMATS`, same file).

Measured on brain, 2026-11-18, the seven US meshes, tiles that hold chart
data (`~/memdiag/nodepth.js`, output `~/memdiag/nodepth.out`): 193,497 km²
without depth in 23,861 patches. 375 patches that reach where the charts
stop hold 183,414 km² (94.8 %), nearly all of it in a few very large ones
offshore; 9,366 patches surrounded by
charted depth hold 9,011 km² (two of them 8,523 km²); 14,120 patches that
touch the shore only hold 1,072 km², and the charted water beside those is
under 2 m for 66 to 95 % of their borders, by mesh. How the area splits
between the three cases is not measured.

Needs (decision of 2026-11-21, [decisions.md](decisions.md)), design
first, in this order: the mesh build change (for each spot, the most
detailed zoom at which the chart covers it; in a scratch copy only on
2026-11-21), the meshes rebuilt, then the router change here
(`blockedTriangles` in `src/engine/mesh/route.ts`, `blockedKind` in
`src/engine/mesh/check.ts`), so that inside the US chart mesh a route does
not cross a triangle with no charted depth.

Not decided, to be asked with the design: what the router does with water
inside a mesh's rectangle that no chart covers (around 42.6307, −67.3709,
for example), in a tile that also has charted water.

Until the router change is built, a triangle with no depth is still
usable.

## A wave limit when the forecast has no waves: warn

Owner, 2026-11-18: warn. Today, when a wave limit is set and the forecast
the route uses has no wave data, the limit is not checked and nothing says
so (`scoreCandidatesFromParent`, `src/engine/legsim.ts`; a run counts as
having waves only when every step has `swh`, `mwp` and `mwd`:
`ForecastStore.hasWaves`, `src/data/forecast.ts`). Not shown to happen (it
needs ECMWF to publish a step without its wave fields, or a chart-mesh leg
planned with calm wind). Needs, design first: a warning on the route, that
the owner cannot miss, saying the wave limit was not checked because the
forecast had no waves; on every path that times a leg (coastline, chart
mesh, both routers).

## "Automatic" polar: warn when the Polar Management polar cannot be used

Owner, 2026-11-18: warn. Today `detectManagedPolar`
(`src/plugin/managedpolar.ts`) catches every error of `loadManagedPolar`
and answers "no managed polar", so `dispatchRoute` (`src/index.ts`) sends
the route with none and it runs on the default polar, silently. Needs,
design first: tell "no Polar Management, or no active polar selected" (the
default polar, no warning, as now) from "an active polar is selected and
could not be used" (the default polar, with a warning on the route that the
owner cannot miss, naming the polar and the reason). The explicit Signal K
polar choice keeps failing the route with the reason, as now.

## Chart mesh: a fixed bridge or cable with no charted height

Today a boat is routed under it and nothing says so: the mesh carries no
clearance and no flag for it, so it is the same as open sky
(`blockedTriangles` in `src/engine/mesh/route.ts` blocks only a clearance
that is charted and too low). District 1 harbour charts: 1,473 of 1,930
fixed bridges have no charted height, 242 of them over water charted 2 m or
deeper (counts and method in the mesh build's TODO).

Owner, 2026-11-18, for when the mesh marks them: "Block with load warning.
Also add to the TODO a user override when encountered and there is no way
around."

Needs, design first, after the mesh build marks them:

- the router blocks a triangle under a fixed bridge, cable, pipeline or
  conveyor with no charted height, for every boat, and the route says so
  plainly where it mattered (a warning the user cannot miss);
- a user override: when a route meets one and there is no way round, the
  user can choose to pass under it, and the route then names each one it
  passes under with its position.

No change here until the mesh build marks them.
