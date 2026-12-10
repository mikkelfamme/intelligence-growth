import type { RecordData } from "../db/store";
import type { Fields } from "./contracts";
import { AppError } from "./contracts";
import { assertArtifactInput } from "./model-input";

export function confirmModelInput(data:Fields,mode:string) {
  assertArtifactInput(data,mode);
  if(mode==="production"&&data.profile==="smoke") throw new AppError("validation_error","Modelforløb med demoprofil kan køres i det særskilte demomiljø.");
  return data;
}
export function validateExperimentRegistration(original:RecordData,data:Fields) {
  if(original.data.preregistration&&JSON.stringify(data.preregistration)!==JSON.stringify(original.data.preregistration)) {
    throw new AppError("preregistered","Behold originalen. Ændringer efter præregistrering gemmes som en ny version.",409);
  }
}
