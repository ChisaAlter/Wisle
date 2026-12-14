import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
function r({code:e,message:t}){return{ok:!1,error:{code:e,message:t,details:{}}}}function c(e){return r({code:"bad-request",message:e})}function n(){return r({code:"cancelled",message:"The request was cancelled."})}export{r as a,c as b,n as c};
