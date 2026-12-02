export type BackupStatus = {lastCreatedAt:string|null,due:boolean};
export type DailyView = {
 v2Active: {id:string;title:string;subjectTitle:string;subjectId:string;assignedDate:string;minutes:number|null}[];
 backup:BackupStatus;
};
