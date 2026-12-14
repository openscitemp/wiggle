import {
  CircleStyle, DataTileSource, Feature, Fill, GeoMap, getPointResolution, getProjection, Interaction,
  LineString, Point, Polygon, proj4, registerProjection, Stroke, Style, TileGrid,
  transform, VectorLayer, VectorSource, View, WebGLTileLayer,
} from "./vendor/rendering.min.js?v=7";
import { ATLANTIC, WORLD } from "./terrain-grid.js?v=7";

const GEOGRAPHIC = "EPSG:4326";
const METERS_PER_DEGREE = getProjection(GEOGRAPHIC).getMetersPerUnit();
const TILE_SIZE = 128;
const EQUAL_EARTH = "EPSG:8857";
proj4.defs(EQUAL_EARTH, "+proj=eqearth +lon_0=0 +datum=WGS84 +units=m +no_defs");
registerProjection(proj4);
const [east] = transform([180, 0], GEOGRAPHIC, EQUAL_EARTH);
const [, north] = transform([0, 90], GEOGRAPHIC, EQUAL_EARTH);
const equalEarthExtent = [-east, -north, east, north];
getProjection(EQUAL_EARTH).setExtent(equalEarthExtent);
const views = {
  equirectangular: [GEOGRAPHIC, WORLD],
  "equal-earth": [EQUAL_EARTH, equalEarthExtent],
};
const latitudes = Array.from({ length: 37 }, (_, index) => -90 + 5 * index);
const worldOutline = new Polygon([[
  ...latitudes.map((latitude) => [-180, latitude]),
  ...latitudes.toReversed().map((latitude) => [180, latitude]),
  [-180, -90],
]]).transform(GEOGRAPHIC, EQUAL_EARTH);

const relative = ["-", ["band", 1], ["var", "water"]];
const terrainColor = ["case", ["<", relative, 0],
  ["interpolate", ["linear"], relative, -7500, "#142947", -1800, "#216079", 0, "#54bcba"],
  ["interpolate", ["linear"], relative, 0, "#9cab7d", 2400, "#a37850", 6500, "#f0eadd"],
];
// The one-pixel gutter lets the slope samples cross the visible tile edges.
const sampleSpan = ["clamp", ["*", 2 * Math.SQRT2, ["resolution"], ["var", "metersPerUnit"]], 1, 1e8];
const northwestSlope = ["/", ["-", ["band", 1, -1, -1], ["band", 1, 1, 1]], sampleSpan];
const light = ["clamp", ["+", 235, ["*", 150, northwestSlope]], 150, 255];
const shadedTerrain = ["*", terrainColor, ["color", light]];

function geographic({ longitude, latitude }) {
  return [longitude, latitude];
}

export class FlatView {
  constructor(target, terrain, landmarks, select) {
    const { width, height } = terrain.info;
    const overview = new DataTileSource({
      projection: GEOGRAPHIC, tileSize: [width, height], bandCount: 1, interpolate: true, wrapX: false,
      tileGrid: new TileGrid({ extent: WORLD, resolutions: [360 / width], tileSize: [width, height] }),
      loader: () => terrain.heights,
    });
    const reliefStyle = () => ({ variables: { water: 0 }, color: terrainColor });
    this.relief = new WebGLTileLayer({ source: overview, style: reliefStyle() });
    const tileGrid = new TileGrid({
      extent: WORLD,
      tileSize: TILE_SIZE,
      resolutions: Array.from({ length: 19 }, (_, zoom) => 180 / (TILE_SIZE * 2 ** zoom)),
    });
    const source = new DataTileSource({
      projection: GEOGRAPHIC,
      tileSize: TILE_SIZE,
      tileGrid,
      bandCount: 1,
      gutter: 1,
      interpolate: true,
      wrapX: false,
      loader: (z, x, y, { signal }) => {
        const [west, south, east, north] = tileGrid.getTileCoordExtent([z, x, y]);
        const step = tileGrid.getResolution(z);
        return terrain.tile([west - step, south - step, east + step, north + step],
          TILE_SIZE + 2, TILE_SIZE + 2, false, signal);
      },
    });
    this.detail = new WebGLTileLayer({
      source, visible: false,
      style: { variables: { water: 0, metersPerUnit: METERS_PER_DEGREE }, color: shadedTerrain },
    });
    this.waterLevel = 0;
    const transect = new Feature(new LineString([
      [ATLANTIC.west, ATLANTIC.latitude], [ATLANTIC.east, ATLANTIC.latitude],
    ]));
    transect.setStyle(new Style({ stroke: new Stroke({ color: "#eaffed", width: 1.6, lineDash: [4, 4] }) }));
    const cities = landmarks.filter(({ type }) => type === "city").map((place) => new Feature(new Point(geographic(place))));
    const city = new Style({ image: new CircleStyle({
      radius: 2.3, fill: new Fill({ color: "#131f2a" }), stroke: new Stroke({ color: "#fff4cf", width: 1 }),
    }) });
    this.selection = new Feature(new Point([0, 0]));
    this.selection.setStyle(new Style({ image: new CircleStyle({ radius: 5, stroke: new Stroke({ color: "#ffefac", width: 2 }) }) }));
    this.annotations = new VectorSource({ features: [transect, ...cities, this.selection], wrapX: false });
    this.map = new GeoMap({
      target,
      controls: [],
      layers: [this.relief, this.detail,
        new VectorLayer({ source: this.annotations, style: city, className: "ol-layer flat-annotations" })],
    });
    this.map.addInteraction(new Interaction({
      handleEvent: ({ originalEvent }) =>
        originalEvent.pointerType !== "touch" || !target.closest(".browser-zoomed"),
    }));
    this.projection = GEOGRAPHIC;
    this.setProjection("equirectangular");
    this.map.on("change:size", () => {
      if (this.map.getView().getResolution() >= this.fitResolution) this.reset();
    });
    this.map.on("moveend", () => {
      const view = this.map.getView();
      const metres = getPointResolution(view.getProjection(), view.getResolution(), view.getCenter(), "m");
      this.detail.setVisible(terrain.sources.length > 1 && metres / METERS_PER_DEGREE < 1 / 30);
    });
    this.map.on("click", ({ coordinate }) => {
      if (this.projection === EQUAL_EARTH && !worldOutline.intersectsCoordinate(coordinate)) return;
      const [longitude, latitude] = transform(coordinate, this.projection, GEOGRAPHIC);
      if (Number.isFinite(longitude) && Number.isFinite(latitude)
        && Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90) select({ longitude, latitude });
    });
    const layerContainer = this.map.getViewport().querySelector(".ol-layers");
    this.map.on("postrender", ({ frameState }) => {
      if (!frameState) return;
      // Equal Earth's rectangular tile bounds extend past its projected world edge.
      layerContainer.style.clipPath = this.projection === EQUAL_EARTH
        ? `polygon(${worldOutline.getCoordinates()[0].map((point) =>
          this.map.getPixelFromCoordinate(point).map((pixel) => `${pixel}px`).join(" "),
        ).join(", ")})`
        : "";
    });
  }

  setProjection(name) {
    const [projection, extent] = views[name];
    for (const feature of this.annotations.getFeatures()) feature.getGeometry().transform(this.projection, projection);
    this.projection = projection;
    this.extent = extent;
    this.detail.updateStyleVariables({ metersPerUnit: getProjection(projection).getMetersPerUnit() });
    this.map.setView(new View({
      projection,
      center: [0, 0],
      zoom: 0,
      maxZoom: 17,
      enableRotation: false,
      extent,
      constrainOnlyCenter: true,
    }));
    this.reset();
  }

  reset() {
    const size = this.map.getSize();
    if (!size?.every((dimension) => dimension > 24)) return;
    const view = this.map.getView();
    this.fitResolution = view.getResolutionForExtent(this.extent, size.map((dimension) => dimension - 24));
    view.setCenter([0, 0]);
    view.setResolution(this.fitResolution);
  }

  zoom(factor) {
    const view = this.map.getView();
    view.setResolution(Math.min(this.fitResolution, view.getResolution() / factor));
  }

  focus(point) {
    const view = this.map.getView();
    if (view.getResolution() < this.fitResolution) view.setCenter(transform(geographic(point), GEOGRAPHIC, this.projection));
  }

  draw(waterLevel, selection) {
    if (!this.fitResolution) this.reset();
    if (this.waterLevel !== waterLevel) {
      this.waterLevel = waterLevel;
      this.relief.updateStyleVariables({ water: waterLevel });
      this.detail.updateStyleVariables({ water: waterLevel });
    }
    this.selection.getGeometry().setCoordinates(transform(geographic(selection), GEOGRAPHIC, this.projection));
  }
}
