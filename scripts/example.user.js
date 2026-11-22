// ==UserScript==
// @name         Calm 示例脚本
// @namespace    https://github.com/longyakss/calm-scripts
// @version      1.0.0
// @description  示例脚本：在页面右下角显示角标几秒后消失，用于验证脚本分发链路可用
// @author       longyakss
// @match        *://*/*
// @run-at       document-end
// @grant        none
// @updateURL    https://longyakss.github.io/calm-scripts/scripts/example.user.js
// @downloadURL  https://longyakss.github.io/calm-scripts/scripts/example.user.js
// ==/UserScript==

(function () {
  'use strict';

  const badge = document.createElement('div');
  badge.textContent = 'Calm 脚本已加载 v1.0.0';
  Object.assign(badge.style, {
    position: 'fixed',
    right: '12px',
    bottom: '12px',
    zIndex: '2147483647',
    background: 'rgba(15, 17, 21, 0.85)',
    color: '#5b9dff',
    font: '12px/1.6 system-ui, sans-serif',
    padding: '4px 10px',
    borderRadius: '99px',
    pointerEvents: 'none',
  });
  document.body.appendChild(badge);
  setTimeout(() => badge.remove(), 4000);
})();
