/** File names from the same successful run that will be used to build the ZIP. */
export interface SubmissionPackagePreview {
  runId: string;
  sources: string[];
  bblPaths: string[];
}
