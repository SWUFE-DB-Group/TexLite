// Common libraries rather than an inventory of any particular TeX installation.
// See https://tikz.dev/libraries and https://tug.org/docs/latex/pgfplots/pgfplots.pdf.
export const drawingLibraries = {
  usetikzlibrary: [
    "3d", "arrows", "arrows.meta", "automata", "babel", "backgrounds", "bending", "calc", "cd",
    "chains", "circuits.logic.US", "decorations.markings", "decorations.pathmorphing",
    "decorations.pathreplacing", "decorations.text", "external", "fadings", "fit", "graphs",
    "graphdrawing", "intersections", "math", "matrix", "mindmap", "patterns", "patterns.meta",
    "plotmarks", "positioning", "quotes", "shadings", "shapes", "shapes.arrows", "shapes.geometric",
    "shapes.misc", "shapes.multipart", "shapes.symbols", "spy", "svg.path", "through", "trees"
  ],
  usepgfplotslibrary: [
    "colorbrewer", "colormaps", "dateplot", "external", "fillbetween", "groupplots",
    "patchplots", "polar", "smithchart", "statistics", "ternary", "units"
  ]
} as const;

export function isDrawingLibraryCommand(command: string): command is keyof typeof drawingLibraries {
  return Object.hasOwn(drawingLibraries, command);
}
