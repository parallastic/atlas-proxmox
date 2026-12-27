// Use attributes already included in the listing. Looking up names separately
// could block on an external directory service or use the wrong machine's IDs.
export function fileAttributes({ mode, uid, gid }, longname) {
  const fields = {};
  if (Number.isInteger(mode) && mode >= 0 && mode <= 0xffff) fields.mode = mode;
  if (Number.isInteger(uid) && uid >= 0 && uid < 0xffffffff) fields.uid = uid;
  if (Number.isInteger(gid) && gid >= 0 && gid < 0xffffffff) fields.gid = gid;
  // OpenSSH's optional long name starts with mode, link count, owner and group.
  // Accept only conventional names. Permission bits and IDs come from stat.
  if (typeof longname === 'string') {
    const match = /^[bcdlps-][rwxStTs-]{9}\s+\d+\s+([a-zA-Z_][\w.-]{0,63})\s+([a-zA-Z_][\w.-]{0,63})\s+\d+\s/.exec(
      longname.slice(0, 220),
    );
    if (match && fields.uid !== undefined) fields.owner = match[1];
    if (match && fields.gid !== undefined) fields.group = match[2];
  }
  return fields;
}
