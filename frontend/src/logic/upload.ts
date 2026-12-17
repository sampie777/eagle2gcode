import { processDrillFile } from "./processors/drill";
import { processBoardFile } from "./processors/board";
import { Flatcam } from "./flatcam";
import { processTraces } from "./processors/traces";
import { Project } from "./types/project";
import { Eagle } from "./types/eagle";

export namespace Upload {
  export type Type = {
    file: File
    content?: string
    status: "waiting" | "reading" | "done"
  }

  export const fileMatchers = {
    profile: RegExp(`^${Flatcam.TRACES_PROFILE_OUTPUT_FILE}$`),
    traces_top: RegExp(`^${Flatcam.TRACES_TOP_OUTPUT_FILE}$`),
    traces_bottom: RegExp(`^${Flatcam.TRACES_BOTTOM_OUTPUT_FILE}$`),
    silkscreen_top: RegExp(`^${Flatcam.SILKSCREEN_TOP_OUTPUT_FILE}$`),
    silkscreen_bottom: RegExp(`^${Flatcam.SILKSCREEN_BOTTOM_OUTPUT_FILE}$`),
    soldermask_top: RegExp(`^${Flatcam.SOLDERMASK_TOP_OUTPUT_FILE}$`),
    soldermask_bottom: RegExp(`^${Flatcam.SOLDERMASK_BOTTOM_OUTPUT_FILE}$`),
    drill: /^(drill_1_16\.xln|.+_(PTH|NPTH)_Drill\.gbr)$/i,
    board: /^(.*\.brd|.*\.PcbDoc)$/i,
  }

  export const gerberLayerMatchers: readonly { outputFile: string; pattern: RegExp }[] = [
    { outputFile: Flatcam.TRACES_PROFILE_OUTPUT_FILE, pattern: /^(?:.+[_-])?profile\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.TRACES_TOP_OUTPUT_FILE, pattern: /^(?:.+[_-])?copper_(?:signal_)?top\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.TRACES_BOTTOM_OUTPUT_FILE, pattern: /^(?:.+[_-])?copper_(?:signal_)?bot(?:tom)?\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.SILKSCREEN_TOP_OUTPUT_FILE, pattern: /^(?:.+[_-])?(?:silkscreen|legend)_top\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.SILKSCREEN_BOTTOM_OUTPUT_FILE, pattern: /^(?:.+[_-])?(?:silkscreen|legend)_bot(?:tom)?\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.SOLDERMASK_TOP_OUTPUT_FILE, pattern: /^(?:.+[_-])?soldermask_top\.(gbr|ger|pho)$/i },
    { outputFile: Flatcam.SOLDERMASK_BOTTOM_OUTPUT_FILE, pattern: /^(?:.+[_-])?soldermask_bot(?:tom)?\.(gbr|ger|pho)$/i },
  ];

  /**
   * Mirrors the backend's Gerber layer selection: returns a map of chosen filename -> target .gcode output.
   */
  export const getSelectedGerberMap = (filenames: string[]): Map<string, string> => {
    const selected = new Map<string, string>();
    for (const rule of gerberLayerMatchers) {
      const candidates = filenames.filter(name => rule.pattern.test(name));
      if (candidates.length === 0) continue;
      selected.set(candidates[candidates.length - 1], rule.outputFile);
    }
    return selected;
  };

  export const isProjectAvailable = (project: Project): boolean => {
    if (project.profile.length > 0) return true;
    if (project.traces_top.length > 0) return true;
    if (project.traces_bottom.length > 0) return true;
    if (project.silkscreen_top.length > 0) return true;
    if (project.silkscreen_bottom.length > 0) return true;
    if (project.soldermask_top.length > 0) return true;
    if (project.soldermask_bottom.length > 0) return true;
    if (project.drills.length > 0) return true;
    if (isBoardAvailable(project.board)) return true;
    return false;
  }

  export const isBoardAvailable = (board: Eagle.Board): boolean => {
    if (!board) return false;
    if (board.layers?.length > 0) return true;
    if (board.libraries?.length > 0) return true;
    if (board.plain?.length > 0) return true;
    if (board.components?.length > 0) return true;
    if (board.signals?.length > 0) return true;
    return false;
  }

  export const processFile = (project: Project, name: string, content: string) => {
    if (name.match(fileMatchers.board)) return project.board = processBoardFile(content)
    if (name.match(fileMatchers.profile)) return project.profile = processTraces(content)
    if (name.match(fileMatchers.traces_top)) return project.traces_top = processTraces(content)
    if (name.match(fileMatchers.traces_bottom)) return project.traces_bottom = processTraces(content)
    if (name.match(fileMatchers.silkscreen_top)) return project.silkscreen_top = processTraces(content)
    if (name.match(fileMatchers.silkscreen_bottom)) return project.silkscreen_bottom = processTraces(content)
    if (name.match(fileMatchers.soldermask_top)) return project.soldermask_top = processTraces(content)
    if (name.match(fileMatchers.soldermask_bottom)) return project.soldermask_bottom = processTraces(content)
    if (name.match(fileMatchers.drill)) {
      const parsedDrills = processDrillFile(content);
      const existing = project.drills ?? [];
      const combined = [...existing];
      for (const d of parsedDrills) {
        // Prevent duplicate drills if the same file is uploaded multiple times
        const exists = combined.some(c =>
          Math.abs(c.x - d.x) < 0.0001 &&
          Math.abs(c.y - d.y) < 0.0001 &&
          Math.abs(c.size - d.size) < 0.0001
        );
        if (!exists) {
          combined.push(d);
        }
      }
      project.drills = combined;
      return combined;
    }
  }

  export const clearProjectFiles = (project: Project) => {
    project.profile = [];
    project.traces_top = [];
    project.traces_bottom = [];
    project.silkscreen_top = [];
    project.silkscreen_bottom = [];
    project.soldermask_top = [];
    project.soldermask_bottom = [];
    project.drills = [];
    project.board = {
      layers: [],
      libraries: [],
      plain: [],
      components: [],
      signals: [],
    };
    project.isLoaded = false;
  }

  export const removeFileType = (project: Project, type: string) => {
    if (type === "drill") {
      project.drills = [];
    } else if (type === "board") {
      project.board = {
        layers: [],
        libraries: [],
        plain: [],
        components: [],
        signals: [],
      };
    } else if (type in project) {
      (project as any)[type] = [];
    }

    if (!isProjectAvailable(project)) {
      project.isLoaded = false;
    }
  }

  export const recalculateDrills = (project: Project, uploads: Type[]) => {
    project.drills = [];
    const drillUploads = uploads.filter(u => u.file.name.match(fileMatchers.drill) && u.content);
    for (const d of drillUploads) {
      processFile(project, d.file.name, d.content!);
    }
    if (!isProjectAvailable(project)) {
      project.isLoaded = false;
    }
  };

  export const removeFile = (project: Project, fileName: string, remainingUploads: Type[] = []) => {
    let matchedKey: string | null = null;
    for (const key of Object.keys(fileMatchers)) {
      const matcher = (fileMatchers as any)[key];
      if (fileName.match(matcher)) {
        matchedKey = key;
        break;
      }
    }

    if (matchedKey === "drill") {
      recalculateDrills(project, remainingUploads);
    } else if (matchedKey === "board") {
      project.board = { layers: [], libraries: [], plain: [], components: [], signals: [] };
      const remainingBoard = remainingUploads.find(u => u.file.name.match(fileMatchers.board) && u.content);
      if (remainingBoard) {
        processFile(project, remainingBoard.file.name, remainingBoard.content!);
      }
    } else if (matchedKey && matchedKey in project) {
      (project as any)[matchedKey] = [];
      const remainingMatching = remainingUploads.find(u => u.file.name.match((fileMatchers as any)[matchedKey]) && u.content);
      if (remainingMatching) {
        processFile(project, remainingMatching.file.name, remainingMatching.content!);
      }
    }

    if (!isProjectAvailable(project)) {
      project.isLoaded = false;
    }
  }
}
