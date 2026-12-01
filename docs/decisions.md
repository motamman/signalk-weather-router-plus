# Decisions

Behaviour the owner has looked at and decided. Each entry: what the code
does, where, the decision and its date. A decision here is not reopened
without a new fact.

## 2026-11-18

### Water with no charted depth in a chart mesh: stays usable

A route may use a mesh triangle whose depth is unknown (−999)
(`blockedTriangles` in `src/engine/mesh/route.ts`, `blockedKind` in
`src/engine/mesh/check.ts`). Decision: leave as it is. The reason, the
measurements and what the mesh build would have to record first are in
[TODO.md](TODO.md), "Chart mesh: water with no charted depth".

### A downloaded chart mesh that cannot be opened: dropped, route on the coastline

When a chart mesh's `index.json` cannot be read, or is a version this
plugin does not read, the mesh is left out with a `WARNING: chart mesh
<name> not used: …` line in the route's progress, and the route is
computed without it (`openMeshes` in `src/plugin/worker/route.ts`). In
that mesh's water the route is a coastline route: land from the coastline
data, no depths, rocks or bridges. Decision: "That is exactly how it
should be." A chart mesh is an optional download; without it the plugin
routes on the coastline.

### A chart-mesh leg whose process cannot open the forecast run: calm wind, with a warning

The mesh leg runs in its own process and opens the forecast run from disk.
If it cannot, it prints `WARNING: … the decoded forecast run is not usable
(…); routing with calm wind` and plans the leg with no wind (`loadWind` in
`src/plugin/meshlegtask.ts`). A coastline leg in the same situation fails
the route (`loadAreas` in `src/plugin/worker/route.ts`). The times and the
sail/motor choice on that leg then ignore the forecast; where the boat can
float is not affected. Decision: leave as it is.

Not shown when this was decided: that the case can occur (the run would
have to become unreadable between the route worker reading it and the mesh
process opening it).

### A wave limit when the forecast has no waves: warn

If a wave limit is set and the forecast the route uses has no wave data,
the limit is not checked and nothing says so (`scoreCandidatesFromParent`
in `src/engine/legsim.ts`: the wave heights are read only when the forecast
has waves). Asked as an "if": it needs ECMWF to publish a step without its
wave fields (`decodeSteps` in `src/data/loader.ts` writes such a step, and
`ForecastStore.hasWaves` in `src/data/forecast.ts` is then false for the
whole run), or the calm-wind chart-mesh leg above; neither has been shown
to happen. Decision: warn. The route is returned with a warning the owner
cannot miss, saying the wave limit was not checked because the forecast
had no waves. Not built; owed in [TODO.md](TODO.md).

### "Automatic" polar when the Polar Management polar cannot be used: warn

With the polar source on Automatic and an active polar selected in Polar
Management, a polar that cannot be used (the provider does not answer in
10 s, the polar is not port/starboard symmetric, its format or performance
factor is invalid, the selection changed while loading) has its error
thrown away (`detectManagedPolar` in `src/plugin/managedpolar.ts`), and the
route runs on the plugin's default polar with no warning (`dispatchRoute`
in `src/index.ts`); only the route's summary names that polar and
`internal` as its source. Decision: warn. The route still runs on the
default polar, with a warning the owner cannot miss saying the Polar
Management polar could not be used, and why. With no Polar Management
installed, or no active polar selected, the default polar is the intended
behaviour and gets no warning. Not built; owed in [TODO.md](TODO.md).

### An approximate waypoint with no usable water in its circle: goes to the nearest usable water, any distance

On chart-mesh water, an approximate waypoint where the boat cannot go, with
no usable water inside its circle, is aimed at the nearest usable water
however far (`searchMesh` with `approach`, `src/engine/mesh/route.ts`), and
the progress shows `WARNING: … no water the boat can use within <radius>
of it; the route goes to the nearest usable water, <distance> away at
<lat, lon>` (`runMeshLeg`, `src/engine/mesh/legrun.ts`). No upper limit on
the distance; an exact waypoint is moved at most 1,000 m and fails beyond
(`src/plugin/worker/route.ts`). Asked with "fail when there is none inside
the circle" and "the same 1,000 m as an exact waypoint" as the other
choices. Decision: leave as it is.

### Where the charts end (the chartless-tile rule): measurement delayed until the new mesh is built

In a version 1 mesh, a 0.25° tile in which every triangle has no depth is
treated as outside the charts and its water goes to the coastline search
(`scanNoChartTiles`, `MeshStore.open`, `src/engine/mesh/store.ts`). A
version 2 mesh holds charted water only, and no such tile is looked for in
it (`MESH_FORMATS`, same file). The owner's condition of
2026-10-12: this inference must be measured against the charts' own
coverage before it is trusted. Not done: a comparison on 2026-11-18 used
local chart data of another build than the mesh's and is void. Decision,
2026-11-18: "delay until new mesh is built" (the meshes were being rebuilt
from the charts published that day, so mesh and chart will match).

2026-11-19, the meshes rebuilt and published: the measurement is to be made
in the mesh build itself (the build holds the charts' coverage for every
tile while it runs and records it, so every mesh carries its own
measurement). Design first; owed in the mesh build's TODO. Until it exists
the rule here is unchanged and still unmeasured.

### Under-keel clearance default: stays 0.5 m

The default is 0.5 m (`DEFAULT_UKC_M`, `src/vessel/vessel.ts`); each owner
can set 0 to 3 m on the Defaults tab (`vessel.underKeelClearance`,
`src/plugin/settings.ts`). The first settings file made from an old plugin
config carries over only the motor speed from its vessel section
(`migrateLegacy`), so an old 2.0 m there is not carried. Decision: keep
0.5 m.

### A fixed bridge or cable with no charted height: to be blocked, with a warning and a user override

Today the mesh cannot show one, so a boat is routed under it and nothing
says so. Decision, in the owner's words: "Block with load warning. Also
add to the TODO a user override when encountered and there is no way
around." It cannot be built until the mesh build marks them; what is owed
is in [TODO.md](TODO.md), "Chart mesh: a fixed bridge or cable with no
charted height". Until then the router is unchanged.

## 2026-11-21

### Water with no charted depth inside the US chart mesh: not to be routed across (reverses 2026-11-18)

New facts since "stays usable" (2026-11-18), all measured on District 1:

- Why open water had no depth: the mesh build read only the chart file's
  zoom-16 tiles; coastal-band charts are rendered to zoom 14 only, so their
  depth areas never reached the mesh (the published `01CGD_ENCs.mbtiles`,
  sha256 `ebf80549…e63ccc`: a depth area of 237.7 m at 42.6382, −69.7644 at
  zoom 14, no tile there at zoom 15 or 16).
- A scratch copy of the mesh build that takes, for each spot, the most
  detailed zoom at which the chart covers it built the whole district with
  every gating check passing: water with a depth 201,758 km² of
  252,237 km²; of the 50,479 km² left without one, 12 km² is inside chart
  coverage and the rest is water no chart covers.
- With no-depth triangles closed in that mesh, 4.7 km² of water with a
  depth is separated from the main body (in 29 pieces).

Asked: "Is that the goal: no route across water without a charted depth?"
The owner: "certainly inside the us chart messh". Decision: inside the US
chart mesh a route does not cross water with no charted depth.

Not decided, and to be asked with the design: what the router does with
water inside a mesh's rectangle that no chart covers (around 42.6307,
−67.3709, for example), in a tile that also has charted water. Today a
tile with no depth anywhere is treated as outside the charts and routed on
the coastline (`scanNoChartTiles`, `src/engine/mesh/store.ts`).

Not built. It needs, in this order: the mesh build change in s57Work (in a
scratch copy only on 2026-11-21, not in the repository), the meshes
rebuilt, then the router change here (`blockedTriangles` in
`src/engine/mesh/route.ts`, `blockedKind` in `src/engine/mesh/check.ts`).
Design first. Until then the router is unchanged: a triangle with no depth
is still usable.
