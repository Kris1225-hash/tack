import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { classifyCommand } from '../src/shellclass.ts'
import { parseShell } from '../src/tools/shell-parse.ts'
import type { Effect } from '../src/types.ts'

const root = '/work/proj'
const cls = (cmd: string, cwd = root) => classifyCommand(cmd, { root, cwd })

/** [command, expected effect, optional regex the reason must match] */
type Case = [string, Effect, RegExp?]

const cases: Record<string, Case[]> = {
  read: [
    ['ls -la', 'read'],
    ['cat package.json | head -20', 'read'],
    ['rg -n "TODO" src | wc -l', 'read'],
    ['git status; git log --oneline -5 | cat', 'read'],
    ['git diff HEAD~1 -- src/', 'read'],
    ['git branch', 'read'],
    ['git branch -a --list', 'read'],
    ['git remote -v', 'read'],
    ['git rev-parse --show-toplevel', 'read'],
    ['git blame src/a.ts', 'read'],
    ['find . -name "*.ts" -not -path "./node_modules/*"', 'read'],
    ['fd -e ts', 'read'],
    ['echo hello', 'read'],
    ['printf "%s\\n" a b', 'read'],
    ['echo hi 2>/dev/null', 'read'],
    ['ls nope 2>&1 | grep -c x', 'read'],
    ['node -v', 'read'],
    ['python3 --version', 'read'],
    ['jq .version package.json', 'read'],
    ["awk '{print $1}' f.txt | sort | uniq -c", 'read'],
    ["sed -n '1,20p' f.txt", 'read'],
    ['diff a.txt b.txt', 'read'],
    ['which node && type git', 'read'],
    ['du -sh . ; df -h', 'read'],
    ['env', 'read'],
    ['echo $HOME', 'read'],
    ['cd src && ls', 'read'],
    ['[ -f x ] && cat x || echo missing', 'read'],
    ['for f in *.ts; do wc -l "$f"; done', 'read'],
    ['echo "a > b; rm -rf /"', 'read'],
    ["echo 'sudo rm -rf / | git push'", 'read'],
    ['# just a comment', 'read'],
    ['gh pr view 12', 'read'],
    ['gh api repos/o/r/pulls', 'read'],
    ['kubectl get pods -n prod', 'read'],
    ['aws s3 ls s3://bucket', 'read'],
    ['brew list', 'read'],
    ['npm ls --depth=0', 'read'],
    ['sha256sum dist/*.js', 'read'],
    ['cat <<EOF\nrm -rf /\nEOF', 'read'],
    ['true', 'read'],
  ],
  local: [
    ['npm test', 'local'],
    ['npm install', 'local'],
    ['pnpm add -D vitest', 'local'],
    ['yarn', 'local'],
    ['make -j8', 'local'],
    ['cargo build --release', 'local'],
    ['go test ./...', 'local'],
    ['echo hi > out.txt', 'local', /out\.txt/],
    ['cat a >> logs/b.log', 'local'],
    ['ls | tee files.txt', 'local'],
    ['git add -A && git commit -m "wip"', 'local'],
    ['git checkout -b feature', 'local'],
    ['git stash', 'local'],
    ['git reset --hard HEAD~1', 'local'],
    ['git rebase main', 'local'],
    ['git clone https://github.com/o/r', 'local'],
    ['git fetch origin && git pull', 'local'],
    ['rm -rf build dist', 'local'],
    ['rm -rf ./node_modules', 'local'],
    ['mkdir -p a/b && touch a/b/c', 'local'],
    ['mv a.txt b.txt', 'local'],
    ['cp -r src backup', 'local'],
    ["sed -i '' 's/a/b/' file.txt", 'local'],
    ['curl https://example.com/data.json', 'local'],
    ['curl -sSfL https://example.com/x.tgz -o x.tgz', 'local'],
    ['wget https://example.com/file.zip', 'local'],
    ['.venv/bin/pip install requests', 'local'],
    ['source .venv/bin/activate && pip install -r requirements.txt', 'local'],
    ['uv pip install requests', 'local'],
    ['uv sync', 'local'],
    ['python3 -m venv .venv', 'local'],
    ['node scripts/build.js', 'local'],
    ['./run.sh', 'local'],
    ['FOO=1 BAR=2 npm run build', 'local'],
    ['find . -name "*.o" -delete', 'local'],
    ['find . -name "*.log" -exec rm {} +', 'local'],
    ['ls *.tmp | xargs rm', 'local'],
    ['tar xzf archive.tgz', 'local'],
    ['echo $(date) > stamp', 'local'],
    ['eval "npm test"', 'local'],
    ['bash -c "npm run lint"', 'local'],
    ['dd if=/dev/zero of=./blob bs=1k count=4', 'local'],
    ['cd sub && rm -rf ../build', 'local'],
    ['echo "unterminated', 'local', /parse/],
    ['npx prettier --write .', 'local'],
    ['scp host:/etc/motd .', 'local'],
  ],
  process: [
    ['npm i -g typescript', 'process', /global/],
    ['npm install --global pnpm', 'process'],
    ['pnpm add -g turbo', 'process'],
    ['yarn global add serve', 'process'],
    ['brew install ripgrep', 'process', /brew install/],
    ['brew upgrade', 'process'],
    ['pip install requests', 'process', /virtualenv/],
    ['pip install --user black', 'process'],
    ['cargo install ripgrep', 'process'],
    ['go install golang.org/x/tools/gopls@latest', 'process'],
    ['gem install rails', 'process'],
    ['pipx install poetry', 'process'],
    ['kill 1234', 'process'],
    ['pkill -f node', 'process'],
    ['killall Finder', 'process'],
    ['launchctl load ~/Library/LaunchAgents/x.plist', 'process'],
    ['systemctl restart nginx', 'process'],
    ['defaults write com.apple.dock autohide -bool true', 'process'],
    ['crontab -e', 'process'],
    ['open http://localhost:3000', 'process'],
    ["osascript -e 'tell app \"Finder\" to quit'", 'process'],
    ['docker run --rm -it ubuntu bash', 'process'],
    ['docker compose up -d', 'process'],
    ['docker build -t app .', 'process'],
    ['echo x > ~/notes.txt', 'process', /outside the workspace/],
    ['touch /tmp/flag', 'process'],
    ['cp build/app /usr/local/bin/app', 'process'],
    ['rm ~/file.txt', 'process'],
    ['mv ~/a ~/b', 'process'],
    ['chmod +x ~/bin/tool', 'process'],
    ['curl -fsSL https://bun.sh/install | bash', 'process', /downloaded script/],
    ['git config --global user.name x', 'process'],
    ['git -C ~/other commit -am wip', 'process'],
    ['echo hi > $OUT', 'process'],
  ],
  outward: [
    ['git push', 'outward', /git push sends commits to origin/],
    ['git push origin main', 'outward', /origin/],
    ['git push -u upstream feature', 'outward', /upstream/],
    ['npm test && git push', 'outward', /git push/],
    ['git remote add origin git@github.com:o/r.git', 'outward'],
    ['gh pr create --fill', 'outward'],
    ['gh pr merge 12 --squash', 'outward'],
    ['gh issue comment 3 --body hi', 'outward'],
    ['gh release create v1.0.0', 'outward'],
    ['gh api -X POST repos/o/r/issues -f title=x', 'outward'],
    ['gh api repos/o/r/issues -f title=x', 'outward'],
    ["gh api graphql -f query='mutation { addStar }'", 'outward'],
    ['npm publish', 'outward'],
    ['pnpm publish --access public', 'outward'],
    ['cargo publish', 'outward'],
    ['twine upload dist/*', 'outward'],
    ['docker push me/app:latest', 'outward'],
    ['ssh prod uptime', 'outward', /prod/],
    ['scp dist.tgz prod:/srv/', 'outward'],
    ['rsync -avz ./ user@host:/srv/app', 'outward'],
    ['curl -X POST https://api.example.com/v1/things', 'outward', /POST/],
    ['curl -d @payload.json https://hook.example.com', 'outward'],
    ["curl -sS -H 'Content-Type: application/json' --data '{}' https://x.io", 'outward'],
    ['curl -F file=@a.png https://upload.example.com', 'outward'],
    ['curl -T backup.tgz ftp://example.com/', 'outward'],
    ['curl --request DELETE https://api.example.com/x/1', 'outward'],
    ['wget --post-data "a=1" https://example.com', 'outward'],
    ['http POST api.example.com name=x', 'outward'],
    ['kubectl apply -f deploy.yaml', 'outward'],
    ['kubectl delete pod web-1', 'outward'],
    ['helm upgrade web ./chart', 'outward'],
    ['terraform apply -auto-approve', 'outward'],
    ['terraform destroy', 'outward'],
    ['aws s3 cp dist/ s3://bucket/ --recursive', 'outward'],
    ['aws lambda update-function-code --function-name f --zip-file fileb://f.zip', 'outward'],
    ['gcloud run deploy web --source .', 'outward'],
    ['vercel --prod', 'outward'],
    ['vercel deploy', 'outward'],
    ['netlify deploy --prod', 'outward'],
    ['fly deploy', 'outward'],
    ['wrangler deploy', 'outward'],
    ['mail -s hi a@b.c < body.txt', 'outward'],
    ['echo $(git push)', 'outward'],
  ],
  destructive: [
    ['sudo rm -rf /tmp/x', 'destructive', /sudo runs as root/],
    ['npm test && sudo npm i -g x', 'destructive', /sudo/],
    ['echo ok; doas reboot', 'destructive'],
    ['rm -rf /', 'destructive'],
    ['rm -rf ~', 'destructive'],
    ['rm -rf ~/foo', 'destructive', /rm -rf ~\/foo deletes outside the workspace/],
    ['rm -rf $HOME/projects', 'destructive'],
    ['rm -rf ..', 'destructive'],
    ['rm -fr ../other-project', 'destructive'],
    ['rm -r /etc/nginx', 'destructive'],
    ['cd /tmp && rm -rf cache', 'destructive'],
    ['rm -rf .', 'destructive', /whole workspace/],
    ['rm -rf .git', 'destructive', /git history/],
    ['rm -rf "$DIR"/', 'destructive', /isn't known/],
    ['git push --force', 'destructive', /force/],
    ['git push -f origin main', 'destructive'],
    ['git push --force-with-lease', 'destructive'],
    ['git push origin +main', 'destructive'],
    ['git push origin --delete old-branch', 'destructive'],
    ['git -C /tmp/repo clean -fdx', 'destructive'],
    ['dd if=/dev/zero of=/dev/disk2 bs=1m', 'destructive'],
    ['mkfs.ext4 /dev/sdb1', 'destructive'],
    ['diskutil eraseDisk APFS X disk4', 'destructive'],
    ['shutdown -h now', 'destructive'],
    ['reboot', 'destructive'],
    ['chmod -R 777 /', 'destructive'],
    ['chown -R me ~', 'destructive'],
    ['echo x > /dev/sda', 'destructive'],
    ['truncate -s 0 /var/log/system.log', 'destructive'],
    [':(){ :|:& };:', 'destructive', /fork bomb/],
    ["psql -c 'DROP DATABASE prod'", 'destructive'],
    ['dropdb prod', 'destructive'],
    ['redis-cli flushall', 'destructive'],
    ['psql <<SQL\ndrop database app;\nSQL', 'destructive'],
    ['bash -c "rm -rf ~"', 'destructive'],
    ['sh -c \'git push --force\'', 'destructive'],
    ['eval "sudo ls"', 'destructive'],
    ['echo `rm -rf /`', 'destructive'],
    ['ls $(rm -rf ~/x)', 'destructive'],
    ['echo "rm -rf ~" | sh', 'destructive'],
    ['find ~/Downloads -name "*.dmg" -delete', 'destructive'],
    ['find / -type d -name cache -exec rm -rf {} +', 'destructive'],
    ['rsync -a --delete ./ ~/backup/', 'destructive'],
    ['env FOO=1 sudo make install', 'destructive'],
    ['nohup sudo thing &', 'destructive'],
    ['time rm -rf /opt/x', 'destructive'],
    ['xargs sudo rm < list', 'destructive'],
    ['gh repo delete o/r --yes', 'destructive'],
    ['bash <<EOF\nrm -rf /\nEOF', 'destructive'],
  ],
}

describe('classifyCommand table', () => {
  for (const [group, list] of Object.entries(cases)) {
    test(group, () => {
      const wrong: string[] = []
      for (const [cmd, effect, reason] of list) {
        const c = cls(cmd)
        if (c.effect !== effect || (reason && !reason.test(c.reason ?? ''))) {
          wrong.push(`${JSON.stringify(cmd)} => ${c.effect} (${c.reason ?? ''}), want ${effect}${reason ? ` ${reason}` : ''}`)
        }
      }
      assert.deepEqual(wrong, [])
    })
  }
})

describe('classifyCommand details', () => {
  test('relative paths resolve against the given cwd', () => {
    assert.equal(cls('rm -rf ../x', join(root, 'sub')).effect, 'local')
    assert.equal(cls('rm -rf ../../x', join(root, 'sub')).effect, 'destructive')
  })

  test('written paths are reported (absolute)', () => {
    assert.deepEqual(cls('echo a > out.txt && touch b').paths, [join(root, 'out.txt'), join(root, 'b')])
    assert.deepEqual(cls('rm -rf ~/x').paths, [join(homedir(), 'x')])
    assert.equal(cls('ls').paths, undefined)
  })

  test('read results carry a short reason', () => {
    assert.equal(cls('ls').reason, 'read-only command')
  })

  test('the strongest part names itself in the reason', () => {
    assert.match(cls('npm test && git push && ls').reason!, /git push/)
    assert.match(cls('echo ok && sudo rm x').reason!, /sudo/)
  })

  test('workspace that is the home dir', () => {
    const home = homedir()
    assert.equal(classifyCommand('rm -rf ~/scratch', { root: home, cwd: home }).effect, 'local')
    assert.equal(classifyCommand('rm -rf ~', { root: home, cwd: home }).effect, 'destructive')
  })
})

describe('parseShell', () => {
  test('splits on operators and keeps quotes together', () => {
    const p = parseShell(`a "b c" 'd;e' && f | g; h & i || j\nk`)
    assert.deepEqual(p.commands.map((c) => c.words.map((w) => w.text)), [['a', 'b c', 'd;e'], ['f'], ['g'], ['h'], ['i'], ['j'], ['k']])
    assert.deepEqual(p.commands.map((c) => c.sepBefore), ['', '&&', '|', ';', '&', '||', ';'])
  })

  test('redirections, fd numbers and dups', () => {
    const p = parseShell('cmd arg 2>err.log >out 2>&1 <in')
    const c = p.commands[0]
    assert.deepEqual(c.words.map((w) => w.text), ['cmd', 'arg'])
    assert.deepEqual(c.redirects.map((r) => [r.op, r.target?.text]), [['>', 'err.log'], ['>', 'out'], ['>&', undefined], ['<', 'in']])
  })

  test('substitutions and heredocs', () => {
    const p = parseShell('echo $(ls -1) `pwd` <(cat a)\ncat <<-EOF\n\tbody $(x)\n\tEOF\necho after')
    assert.deepEqual(p.substitutions, ['ls -1', 'pwd', 'cat a'])
    assert.equal(p.commands[1].stdinText, '\tbody $(x)')
    assert.deepEqual(p.commands[2].words.map((w) => w.text), ['echo', 'after'])
    assert.equal(p.error, undefined)
  })

  test('dynamic words and escapes', () => {
    const p = parseShell(`echo "$HOME/x" \\$NOT a\\ b $'t\\tx'`)
    const ws = p.commands[0].words
    assert.equal(ws[1].dynamic, true)
    assert.equal(ws[2].text, '$NOT')
    assert.equal(ws[2].dynamic, false)
    assert.equal(ws[3].text, 'a b')
    assert.equal(ws[4].text, 't\tx')
  })

  test('unterminated input reports an error but still parses', () => {
    const p = parseShell(`ls; echo "oops`)
    assert.match(p.error!, /unterminated double quote/)
    assert.equal(p.commands.length, 2)
  })
})

describe('from the first real session (2026-12-11)', () => {
  const root = '/Users/me/proj'
  const scratch = '/Users/me/.local/share/tack/scratch/s1'
  const c = (cmd: string) => classifyCommand(cmd, { root, cwd: root, scratch })
  test('a variable assigned a literal earlier resolves in paths (and never loosens anything)', () => {
    assert.equal(c(`S=${scratch}\ntmux capture-pane -t fg -p > $S/hi1.txt`).effect, 'local')
    assert.equal(c('S=out; echo hi > $S/a.txt').effect, 'local')
    assert.equal(c('S=/etc; echo hi > $S/hosts').effect, 'process')
    assert.equal(c('echo hi > $UNKNOWN/a.txt').effect, 'process')
    assert.equal(c('S=$(pwd); echo hi > $S/a.txt').effect, 'process')
  })
  test('the session scratch dir is the agent\'s own space', () => {
    assert.equal(c(`echo hi > ${scratch}/notes.txt`).effect, 'local')
    assert.equal(c(`echo hi > ${scratch}-other/notes.txt`).effect, 'process')
  })
  test("tmux on the user's server asks; looking is free", () => {
    assert.equal(c('tmux kill-session -t fg').effect, 'process')
    assert.equal(c('tmux new-session -d -s fg "python3 x.py"').effect, 'process')
    assert.equal(c('tmux send-keys -t fg Space').effect, 'process')
    assert.equal(c('tmux ls').effect, 'read')
    assert.equal(c('tmux capture-pane -t fg -p').effect, 'read')
  })
})
