import { z } from "zod";
import { AppError } from "./contracts";
import type { Fields } from "./contracts";

export function assertArtifactInput(input:Fields,mode:string) {
  if(input.fixture!==undefined && mode==="production") throw new AppError("demo_input_forbidden","Syntetiske modelsæt kan bruges i et separat demo- eller testmiljø.",422);
  if(input.modelArtifact!==undefined && !z.uuid().safeParse(input.modelArtifact).success) throw new AppError("validation_error","Modelartefaktet skal have et gemt model-id.");
}
