export const clinicZone="America/New_York";
export function validZone(zone:unknown):string {
    if(typeof zone!=="string" || !zone || zone.length>80)return clinicZone;
    try {return new Intl.DateTimeFormat("en",{timeZone:zone}).resolvedOptions().timeZone;}
    catch {return clinicZone;}
}
export function browserZone(){
    try {return validZone(localStorage.getItem("loopp-timezone") || Intl.DateTimeFormat().resolvedOptions().timeZone);}
    catch {return validZone(Intl.DateTimeFormat().resolvedOptions().timeZone);}
}
