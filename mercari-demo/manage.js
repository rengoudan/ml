// 命令行管理工具：创建或提升管理员账号（直接读写 SQLite 数据库 data/mercari.db，不经过网页）
// 用法：
//   $env:ADMIN_PASSWORD = "新管理员的密码"; node manage.js create-admin <用户名>
//   $env:ADMIN_PASSWORD = "新密码"; node manage.js set-password <用户名>   （忘记密码时重设）
//   node manage.js list-admins
// 服务运行中也可以执行（SQLite 的 WAL 模式允许读写并存）。
const account = require('./account');

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'create-admin') {
    if (!arg) throw new Error('用法：node manage.js create-admin <用户名>');
    const r = account.cliCreateAdmin(arg, process.env.ADMIN_PASSWORD || '');
    const label = { created: '已创建管理员', promoted: '已设为管理员', already: '该账号已经是管理员' }[r.status];
    console.log(`${label}：@${r.user.username}（#${r.user.id}）`);
    if (r.status === 'created') console.log('请用这个用户名和你设置的密码登录前台，然后打开 /admin。');
  } else if (cmd === 'set-password') {
    if (!arg) throw new Error('用法：node manage.js set-password <用户名>');
    const r = account.cliSetPassword(arg, process.env.ADMIN_PASSWORD || '');
    console.log(`已重设 @${r.user.username}（#${r.user.id}）的密码，原有登录已全部失效，请用新密码重新登录。`);
  } else if (cmd === 'list-admins') {
    const list = account.cliListAdmins();
    console.log(list.length ? list.map((u) => `@${u.username}（#${u.id}）${u.disabled ? ' [已停用]' : ''}`).join('\n') : '没有管理员');
  } else {
    console.log('用法：\n  node manage.js create-admin <用户名>   （密码通过环境变量 ADMIN_PASSWORD 提供）\n  node manage.js list-admins');
    process.exitCode = 1;
  }
} catch (e) {
  console.error('失败：' + e.message);
  process.exitCode = 1;
}
