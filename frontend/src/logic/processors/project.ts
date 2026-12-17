import { Dimension, Project } from "../types/project";
import { GcodeConfig, Location, OutOfBoundsOption, Trace } from "../types/gcode";
import { Drill } from "../types/cam";
import { Eagle } from "../types/eagle";
import { length } from "../utils/math";

export const getBoundaries = (locations: Location[]): Dimension & { minimumPointWasUndefined: boolean } => {
  let minX: number | undefined;
  let maxX: number | undefined;
  let minY: number | undefined;
  let maxY: number | undefined;

  const checkForBoundaries = (it: Location) => {
    if (minX == undefined || it.x < minX) minX = it.x;
    if (maxX == undefined || it.x > maxX) maxX = it.x;
    if (minY == undefined || it.y < minY) minY = it.y;
    if (maxY == undefined || it.y > maxY) maxY = it.y;
  };

  locations.forEach(checkForBoundaries);

  return {
    x: minX ?? 0,
    y: minY ?? 0,
    width: maxX != undefined ? maxX - (minX ?? 0) : 0,
    height: maxY != undefined ? maxY - (minY ?? 0) : 0,
    minimumPointWasUndefined: minX == undefined && minY == undefined,
  };
};

export const getProjectDimensions = (project: Project): Dimension => {
  const allTraces: Trace = [
    project.profile,
    project.traces_top,
    project.traces_bottom,
    project.silkscreen_top,
    project.silkscreen_bottom,
    project.soldermask_top,
    project.soldermask_bottom
  ]
    .flatMap(traces => traces.flatMap(trace => trace.filter(it => it.enabled)));
  const dimension = getBoundaries(allTraces);

  if (dimension.minimumPointWasUndefined) {
    if (project.board && project.board.plain && project.board.plain.length > 0) {
      const boardPoints = project.board.plain.flatMap(w => [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }]);
      const boardDimension = getBoundaries(boardPoints);
      if (!boardDimension.minimumPointWasUndefined) {
        dimension.x = boardDimension.x;
        dimension.y = boardDimension.y;
        dimension.width = boardDimension.width;
        dimension.height = boardDimension.height;
        dimension.minimumPointWasUndefined = false;
      }
    }
  }

  if (dimension.minimumPointWasUndefined) {
    const drillDimension = getBoundaries(project.drills);

    if (dimension.x == undefined || drillDimension.x < dimension.x) dimension.x = drillDimension.x;
    if (dimension.y == undefined || drillDimension.y < dimension.y) dimension.y = drillDimension.y;
    if (dimension.width == undefined || drillDimension.x + drillDimension.width > dimension.x + dimension.width) dimension.width = drillDimension.width;
    if (dimension.height == undefined || drillDimension.y + drillDimension.height > dimension.y + dimension.height) dimension.height = drillDimension.height;
  }

  return dimension;
};

export const getProjectAlignmentDrills = (project: Project): Drill[] => {
  let leftMostHole: Drill | undefined;
  let rightMostHole: Drill | undefined;

  project.drills
    .filter(it => it.size < 1.5)
    .forEach(it => {
      if (leftMostHole == undefined || length(it) < length(leftMostHole)) leftMostHole = it;
      if (rightMostHole == undefined || length(it) > length(rightMostHole)) rightMostHole = it;
    });

  if (leftMostHole == undefined || rightMostHole == undefined) {
    // If there are no small drills, then ignore the size constraint
    project.drills
      .forEach(it => {
        if (leftMostHole == undefined || length(it) < length(leftMostHole)) leftMostHole = it;
        if (rightMostHole == undefined || length(it) > length(rightMostHole)) rightMostHole = it;
      });
  }

  if (leftMostHole == undefined) leftMostHole = rightMostHole;
  if (rightMostHole == undefined) rightMostHole = leftMostHole;
  if (leftMostHole == undefined || rightMostHole == undefined) return [];

  return [leftMostHole, rightMostHole];
};

export const setTracesVisibility = (project: Project, config: GcodeConfig) => {
  const profileDimensions = getBoundaries(project.profile.flatMap(it => it));

  const process = (traces: Trace[], outOfBounds: OutOfBoundsOption) => traces.forEach(trace => {
    const checkIfOutOfBounds = (it: Location) =>
      it.x < profileDimensions.x
      || it.y < profileDimensions.y
      || it.x > profileDimensions.x + profileDimensions.width
      || it.y > profileDimensions.y + profileDimensions.height;

    if (outOfBounds == OutOfBoundsOption.Ignore) {
      trace.forEach(it => it.enabled = true);
    } else if (outOfBounds == OutOfBoundsOption.Hide) {
      const isOutOfBounds = trace.some(checkIfOutOfBounds);
      trace.forEach(it => it.enabled = !isOutOfBounds);
    } else if (outOfBounds == OutOfBoundsOption.Crop) {
      trace.forEach(it => it.enabled = !checkIfOutOfBounds(it));
    }
  });

  process(project.traces_top, config.traces.outOfBounds);
  process(project.traces_bottom, config.traces.outOfBounds);
  process(project.soldermask_top, config.traces.outOfBounds);
  process(project.soldermask_bottom, config.traces.outOfBounds);
  process(project.silkscreen_top, config.silkscreen.outOfBounds);
  process(project.silkscreen_bottom, config.silkscreen.outOfBounds);
};

/** Shifts all project geometry so the left- and bottom-most coordinate is at (0, 0). */
export const moveProjectToOrigin = (project: Project): boolean => {
  const traceArrays: Trace[][] = [
    project.profile,
    project.traces_top,
    project.traces_bottom,
    project.silkscreen_top,
    project.silkscreen_bottom,
    project.soldermask_top,
    project.soldermask_bottom,
  ];

  let minX: number | undefined;
  let minY: number | undefined;

  const includePoint = (x: number, y: number) => {
    if (minX === undefined || x < minX) minX = x;
    if (minY === undefined || y < minY) minY = y;
  };

  for (const traces of traceArrays) {
    for (const trace of traces) {
      for (const point of trace) {
        if (point.enabled) includePoint(point.x, point.y);
      }
    }
  }

  if (minX === undefined || minY === undefined) {
    for (const drill of project.drills) {
      includePoint(drill.x, drill.y);
    }
  }

  if (minX === undefined || minY === undefined) {
    for (const wire of project.board?.plain ?? []) {
      includePoint(wire.x1, wire.y1);
      includePoint(wire.x2, wire.y2);
    }
    for (const signal of project.board?.signals ?? []) {
      for (const wire of signal.wires) {
        includePoint(wire.x1, wire.y1);
        includePoint(wire.x2, wire.y2);
      }
    }
  }

  if (minX === undefined || minY === undefined) {
    for (const component of project.board?.components ?? []) {
      includePoint(component.x, component.y);
    }
  }

  if (minX === undefined || minY === undefined || (minX === 0 && minY === 0)) {
    return false;
  }

  traceArrays.forEach(traces =>
    traces.forEach(trace =>
      trace.forEach(point => {
        point.x -= minX;
        point.y -= minY;
      })
    )
  );

  project.drills.forEach(drill => {
    drill.x -= minX;
    drill.y -= minY;
  });

  const shiftWire = (wire: Eagle.Wire) => {
    wire.x1 -= minX;
    wire.y1 -= minY;
    wire.x2 -= minX;
    wire.y2 -= minY;
  };

  project.board?.plain?.forEach(shiftWire);
  project.board?.signals?.forEach(signal => signal.wires.forEach(shiftWire));
  project.board?.components?.forEach(component => {
    component.x -= minX;
    component.y -= minY;
    component.attributes?.forEach(attr => {
      attr.x -= minX;
      attr.y -= minY;
    });
  });

  return true;
};
