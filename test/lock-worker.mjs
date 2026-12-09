import {lock} from '../lib/service-lock.mjs';
try{
  const unlock=lock(process.argv[2]);
  process.on('SIGTERM',()=>{unlock();process.exit(0);});
  console.log('ready');
  setInterval(()=>{},1000);
}catch(error){
  console.error(error.message);
  process.exitCode=1;
}
