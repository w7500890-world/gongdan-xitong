export const mount='/tickets/'
export function deskPath(slug:string) {
  if(!/^[a-z][a-z0-9_-]{2,47}$/.test(slug) || ['api','assets','healthz','tickets','login','logout'].includes(slug)) throw Error('TICKETS_ADMIN_PATH 配置不合法')
  return mount+slug+'/'
}
