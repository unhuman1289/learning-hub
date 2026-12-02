import {storage} from '../db/storage';
import {readDailyFor} from './daily-view';
export async function readDaily(userId:string,includeAdminOperations=false){return readDailyFor(storage(),userId,includeAdminOperations);}
