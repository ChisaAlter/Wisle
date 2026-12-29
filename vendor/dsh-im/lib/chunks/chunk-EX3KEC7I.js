import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
function r({code:e,message:t}){return{ok:!1,error:{code:e,message:t,details:{}}}}function n(e){return r({code:"bad-request",message:e})}function c(){return r({code:"cancelled",message:"\u8BF7\u6C42\u5DF2\u53D6\u6D88\u3002"})}export{r as a,n as b,c};
