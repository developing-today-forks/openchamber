import './opencodeConfigTestHome';
import { describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { skillDeletionTarget } from '../../ui/src/components/sections/skills/skillLocations';
import { skillRequest } from '../webview/skillRequest';
import { deleteBridgeSkill } from './bridge-skill-deletion';

import {
  createSkill,
  deleteSkill,
  deleteSkillSupportingFile,
  discoverSkills,
  getSkillSources,
  listSnippets,
  MD_FILE_MAX_BYTES,
  parseMdFile,
  readSkillSupportingFile,
  updateSkill,
  writeSkillSupportingFile,
} from './opencodeConfig';
import { BUILT_IN_SKILL_LOCATION, mergeDiscoveredSkills } from './discovered-skills';

// The skill walks state this value at their budget creation in
// opencodeConfig.ts (design #1391); the cap tests below exercise the
// walks at exactly this value.
const SKILL_WALK_MAX_DIRS = 5000;

describe('VS Code skill discovery parity', () => {
  test('deleting a home skill cannot remove the config copy, even on retry', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-home-'));
    const homedir = spyOn(os, 'homedir').mockReturnValue(home);
    const name = path.basename(home);
    const selected = path.join(home, '.opencode', 'skills', name);
    const config = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'skills', name);
    try {
      for (const folder of [selected, config]) {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\n---\n`);
      }
      const remove = (folder) => {
        const skill = { name, path: path.join(folder, 'SKILL.md'), scope: 'user', source: 'opencode' };
        const { location } = skillDeletionTarget(skill, null);
        const url = new URL(`https://localhost/api/config/skills/${name}?${new URLSearchParams(location)}`);
        return deleteBridgeSkill(skillRequest(url, 'DELETE'));
      };
      expect(remove(selected).success).toBe(true);
      expect(fs.existsSync(selected)).toBe(false);
      expect(() => remove(selected)).toThrow();
      expect(fs.existsSync(config)).toBe(true);
      expect(remove(config).success).toBe(true);
      expect(fs.existsSync(config)).toBe(false);
    } finally {
      homedir.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  test('deletes only the selected project source and refuses invalid folder names', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-skill-delete-'));
    const name = path.basename(project);
    const user = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'skills', name);
    const selected = path.join(project, '.opencode', 'skills', name);
    const other = path.join(project, '.agents', 'skills', name);
    const location = { scope: 'project', source: 'opencode' };
    try {
      for (const folder of [user, selected, other]) {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\n---\n`);
      }
      for (const invalid of ['', '.', '..', 'a/b', 'a\\b', '  ', 'a:b']) {
        expect(() => deleteSkill(invalid, project, location)).toThrow('Invalid skill folder name');
      }
      deleteSkill(name, project, location);
      expect(fs.existsSync(selected)).toBe(false);
      expect(fs.existsSync(other)).toBe(true);
      expect(fs.existsSync(user)).toBe(true);
      expect(() => deleteSkill(name, project, location)).toThrow();
      expect(fs.existsSync(user)).toBe(true);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(user, { recursive: true, force: true });
    }
  });

  test('refuses linked skill roots and linked skill directories', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-skill-links-'));
    const root = path.join(project, '.agents', 'skills');
    const outside = path.join(project, 'other');
    const skill = path.join(outside, 'one');
    const remove = () => deleteSkill('one', project, { scope: 'project', source: 'agents' });
    try {
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: one\n---\n');
      fs.mkdirSync(path.dirname(root));
      fs.symlinkSync(outside, root, 'junction');
      expect(remove).toThrow('Invalid skill directory');
      fs.unlinkSync(root);
      fs.mkdirSync(root);
      fs.symlinkSync(skill, path.join(root, 'one'), 'junction');
      expect(remove).toThrow('Invalid skill directory');
      expect(fs.existsSync(skill)).toBe(true);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  test('lists one skill per directory and skips hidden, dependency and nested ones', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-scan-')));
    const write = (relative, name) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`, 'utf8');
    };
    try {
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      write('.agents/skills/parent/SKILL.md', 'parent');
      // Inside a skill: OpenCode does not look there for more skills.
      write('.agents/skills/parent/bundled/inner/SKILL.md', 'inner-skill');
      write('.agents/skills/group/node_modules/dep/skills/dep-skill/SKILL.md', 'dep-skill');
      write('.agents/skills/.hidden/hidden-skill/SKILL.md', 'hidden-skill');
      write('.agents/skills/group/child/SKILL.md', 'child');

      const names = discoverSkills(root)
        .filter((skill) => skill.path.startsWith(root))
        .map((skill) => skill.name)
        .sort();

      expect(names).toEqual(['child', 'parent']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A file link needs elevation on Windows.
  test.skipIf(process.platform === 'win32')('treats a linked SKILL.md as the skill and does not search below it', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-linked-skill-')));
    const write = (relative, name) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`, 'utf8');
    };
    try {
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      write('shared/parent.md', 'parent');
      fs.mkdirSync(path.join(root, '.agents/skills/parent'), { recursive: true });
      fs.symlinkSync(path.join(root, 'shared/parent.md'), path.join(root, '.agents/skills/parent/SKILL.md'));
      write('.agents/skills/parent/bundled/child/SKILL.md', 'nested-child');
      // A grouping folder whose SKILL.md link is dangling still hands down its children.
      fs.mkdirSync(path.join(root, '.agents/skills/group'), { recursive: true });
      fs.symlinkSync(path.join(root, 'missing.md'), path.join(root, '.agents/skills/group/SKILL.md'));
      write('.agents/skills/group/beta/SKILL.md', 'beta');

      const found = discoverSkills(root)
        .filter((skill) => skill.path.startsWith(root))
        .map((skill) => [skill.name, path.relative(root, skill.path).split(path.sep).join('/')])
        .sort((a, b) => a[0].localeCompare(b[0]));

      expect(found).toEqual([
        ['beta', '.agents/skills/group/beta/SKILL.md'],
        ['parent', '.agents/skills/parent/SKILL.md'],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('merges OpenCode API skills with locally discovered fallback skills', () => {
    const merged = mergeDiscoveredSkills(
      [
        { name: 'built-in', path: BUILT_IN_SKILL_LOCATION, scope: 'user', source: 'opencode' },
        { name: 'local-first', path: '/tmp/local-first/SKILL.md', scope: 'user', source: 'agents' },
      ],
      [
        { name: 'local-first', path: '/tmp/local-first/SKILL.md', scope: 'user', source: 'agents' },
        { name: 'local-only', path: '/tmp/local-only/SKILL.md', scope: 'project', source: 'claude' },
      ],
    );

    expect(merged.map((skill) => skill.name)).toEqual(['built-in', 'local-first', 'local-only']);
  });

  test('resolves built-in skills without treating the virtual location as a file', () => {
    const discoveredSkill = {
      name: 'customize-opencode',
      path: BUILT_IN_SKILL_LOCATION,
      scope: 'user',
      source: 'opencode',
      description: 'Customize opencode',
      content: '# Customize opencode\n\nUse for config work.',
    };

    const sources = getSkillSources('customize-opencode', '/tmp/openchamber-vscode-skills-test', discoveredSkill);

    expect(sources.md.exists).toBe(true);
    expect(sources.md.path).toBeNull();
    expect(sources.md.dir).toBeNull();
    expect(sources.md.scope).toBe('user');
    expect(sources.md.source).toBe('opencode');
    expect(sources.md.description).toBe('Customize opencode');
    expect(sources.md.instructions).toBe('# Customize opencode\n\nUse for config work.');
    expect(sources.md.fields).toEqual(['description', 'instructions']);
  });
});
describe('VS Code skill walk directory cap (#1357)', () => {
  const withTempDir = (run) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-walk-'));
    try {
      return run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const writeLeafSkills = (skillsRoot, leafCount) => {
    for (let i = 0; i < leafCount; i += 1) {
      const leaf = path.join(skillsRoot, `d${String(i).padStart(4, '0')}`);
      fs.mkdirSync(leaf, { recursive: true });
      fs.writeFileSync(
        path.join(leaf, 'SKILL.md'),
        `---\nname: cap-skill-${i}\n---\n\nbody\n`,
        'utf8',
      );
    }
  };

  test('discovery stops at the directory cap and keeps the partial results', () => {
    withTempDir((dir) => {
      const skillsRoot = path.join(dir, '.claude', 'skills');
      writeLeafSkills(skillsRoot, SKILL_WALK_MAX_DIRS + 10);

      const discovered = discoverSkills(dir)
        .filter((skill) => skill.path.startsWith(skillsRoot));

      // The root plus SKILL_WALK_MAX_DIRS - 1 leaves are visited.
      expect(discovered).toHaveLength(SKILL_WALK_MAX_DIRS - 1);
    });
  }, 60_000);

  test('discovery is complete for a tree exactly at the directory cap', () => {
    withTempDir((dir) => {
      const skillsRoot = path.join(dir, '.claude', 'skills');
      fs.mkdirSync(skillsRoot, { recursive: true });
      // Empty leaves fill the walk to the cap; the one SKILL.md sits in a
      // leaf, so it is found only if every leaf at the cap is visited.
      for (let i = 0; i < SKILL_WALK_MAX_DIRS - 1; i += 1) {
        fs.mkdirSync(path.join(skillsRoot, `d${String(i).padStart(4, '0')}`));
      }
      const leaf = path.join(skillsRoot, 'd0000');
      fs.writeFileSync(path.join(leaf, 'SKILL.md'), '---\nname: cap-skill-at-bound\n---\n\nbody\n', 'utf8');

      const discovered = discoverSkills(dir)
        .filter((skill) => skill.path.startsWith(skillsRoot));

      expect(discovered.map((skill) => skill.name)).toEqual(['cap-skill-at-bound']);
    });
  }, 60_000);
});

describe('VS Code skill supporting-files caps (#1365)', () => {
  const withTempDir = (run) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-supporting-'));
    try {
      return run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const writeSkill = (skillDir, supporting) => {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: supporting-skill\n---\n\nbody\n',
      'utf8',
    );
    for (const rel of supporting) {
      const filePath = path.join(skillDir, rel);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'x', 'utf8');
    }
  };

  const sourcesFor = (dir, skillDir) => getSkillSources('supporting-skill', dir, {
    name: 'supporting-skill',
    path: path.join(skillDir, 'SKILL.md'),
    scope: 'user',
    source: 'agents',
  });

  test('lists supporting files under the caps without truncation', () => {
    withTempDir((dir) => {
      const skillDir = path.join(dir, 'supporting-skill');
      writeSkill(skillDir, [path.join('references', 'guide.md'), 'notes.txt']);

      const sources = sourcesFor(dir, skillDir);

      expect(sources.md.supportingFilesTruncated).toBe(false);
      expect(sources.md.supportingFiles.map((file) => file.path).sort()).toEqual([
        'notes.txt',
        path.join('references', 'guide.md'),
      ]);
    });
  });

  test('stops at the directory cap and keeps the files found before it', () => {
    withTempDir((dir) => {
      const skillDir = path.join(dir, 'supporting-skill');
      const supporting = [];
      for (let i = 0; i < 5010; i += 1) {
        supporting.push(path.join(`d${String(i).padStart(4, '0')}`, 'note.txt'));
      }
      writeSkill(skillDir, supporting);

      const sources = sourcesFor(dir, skillDir);

      // The root plus 4,999 leaves are visited; each visited leaf adds one file.
      expect(sources.md.supportingFilesTruncated).toBe(true);
      expect(sources.md.supportingFiles).toHaveLength(4999);
    });
  }, 60_000);

  test('is complete for a tree exactly at the directory cap', () => {
    withTempDir((dir) => {
      const skillDir = path.join(dir, 'supporting-skill');
      writeSkill(skillDir, [path.join('d0000', 'note.txt')]);
      for (let i = 1; i < 4999; i += 1) {
        fs.mkdirSync(path.join(skillDir, `d${String(i).padStart(4, '0')}`), { recursive: true });
      }

      const sources = sourcesFor(dir, skillDir);

      expect(sources.md.supportingFilesTruncated).toBe(false);
      expect(sources.md.supportingFiles.map((file) => file.path)).toEqual([
        path.join('d0000', 'note.txt'),
      ]);
    });
  }, 60_000);

  test('stops at the file cap and keeps the files collected before it', () => {
    withTempDir((dir) => {
      const skillDir = path.join(dir, 'supporting-skill');
      const supporting = [];
      for (let i = 0; i < 5010; i += 1) {
        supporting.push(`f${String(i).padStart(4, '0')}.txt`);
      }
      writeSkill(skillDir, supporting);

      const sources = sourcesFor(dir, skillDir);

      expect(sources.md.supportingFilesTruncated).toBe(true);
      expect(sources.md.supportingFiles).toHaveLength(5000);
    });
  }, 60_000);

  test('is complete for a tree exactly at the file cap', () => {
    withTempDir((dir) => {
      const skillDir = path.join(dir, 'supporting-skill');
      const supporting = [];
      for (let i = 0; i < 5000; i += 1) {
        supporting.push(`f${String(i).padStart(4, '0')}.txt`);
      }
      writeSkill(skillDir, supporting);

      const sources = sourcesFor(dir, skillDir);

      expect(sources.md.supportingFilesTruncated).toBe(false);
      expect(sources.md.supportingFiles).toHaveLength(5000);
    });
  }, 60_000);
});

describe('VS Code parseMdFile size gate (#1157)', () => {
  const withTempDir = (run) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-md-cap-'));
    try {
      return run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('exports a positive named cap of 4 MiB', () => {
    expect(MD_FILE_MAX_BYTES).toBe(4 * 1024 * 1024);
  });

  test('refuses an over-cap file with ERR_MD_FILE_TOO_LARGE without parsing it', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'over-cap.md');
      fs.writeFileSync(file, 'a'.repeat(MD_FILE_MAX_BYTES + 1), 'utf8');

      let thrown;
      try {
        parseMdFile(file);
      } catch (error) {
        thrown = error;
      }

      expect(thrown?.code).toBe('ERR_MD_FILE_TOO_LARGE');
      expect(thrown?.message).toContain(String(MD_FILE_MAX_BYTES));
    });
  });

  test('parses a file exactly at the cap byte-identically', () => {
    withTempDir((dir) => {
      const content = 'a'.repeat(MD_FILE_MAX_BYTES);
      const file = path.join(dir, 'at-cap.md');
      fs.writeFileSync(file, content, 'utf8');
      expect(fs.statSync(file).size).toBe(MD_FILE_MAX_BYTES);

      const parsed = parseMdFile(file);

      expect(parsed.frontmatter).toEqual({});
      expect(parsed.body).toBe(content);
    });
  });

  test('parses ordinary frontmatter and keeps missing-file ENOENT behaviour', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'agent.md');
      fs.writeFileSync(file, '---\nname: demo\n---\n\nhello\n', 'utf8');

      const parsed = parseMdFile(file);
      expect(parsed.frontmatter.name).toBe('demo');
      expect(parsed.body).toBe('hello');

      let thrown;
      try {
        parseMdFile(path.join(dir, 'missing.md'));
      } catch (error) {
        thrown = error;
      }
      expect(thrown?.code).toBe('ENOENT');
    });
  });

  test('refuses a file that grows past the cap after the handle stat without buffering it whole (#1410)', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'grown.md');
      fs.writeFileSync(file, 'a'.repeat(MD_FILE_MAX_BYTES + 1024), 'utf8');

      // The descriptor growth case: the handle stat answers the pre-growth
      // size while the read meets the grown file.
      const originalFstatSync = fs.fstatSync;
      const originalReadSync = fs.readSync;
      let requested = 0;
      fs.fstatSync = (fd) => {
        const stats = originalFstatSync(fd);
        Object.defineProperty(stats, 'size', { value: 16 });
        return stats;
      };
      fs.readSync = (fd, buffer, offset, length, position) => {
        requested += length;
        return originalReadSync(fd, buffer, offset, length, position);
      };

      let thrown;
      try {
        parseMdFile(file);
      } catch (error) {
        thrown = error;
      } finally {
        fs.fstatSync = originalFstatSync;
        fs.readSync = originalReadSync;
      }

      expect(thrown?.code).toBe('ERR_MD_FILE_TOO_LARGE');
      expect(requested).toBeGreaterThan(0);
      expect(requested).toBeLessThanOrEqual(MD_FILE_MAX_BYTES + 1);
    });
  });

  test('refuses a non-regular file without blocking (#1410)', () => {
    withTempDir((dir) => {
      let thrown;
      try {
        parseMdFile(dir);
      } catch (error) {
        thrown = error;
      }
      expect(thrown?.message).toMatch(/not a regular file/);
    });
  });

  test('snippet discovery skips an over-cap file and keeps loading the rest', () => {
    withTempDir((dir) => {
      const snippetsDir = path.join(dir, '.opencode', 'snippets');
      fs.mkdirSync(snippetsDir, { recursive: true });
      fs.writeFileSync(path.join(snippetsDir, 'bigone.md'), 'a'.repeat(MD_FILE_MAX_BYTES + 1), 'utf8');
      fs.writeFileSync(path.join(snippetsDir, 'tiny.md'), 'hello', 'utf8');

      const snippets = listSnippets(dir);

      expect(snippets.map((snippet) => snippet.name)).toEqual(['tiny']);
      expect(snippets[0].content).toBe('hello');
    });
  });
});

describe('VS Code skill update Markdown cap ordering (#1444)', () => {
  test('refuses an over-cap Markdown update before touching supporting files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-update-cap-'));
    try {
      const skillDir = path.join(dir, '.opencode', 'skills', 'guarded-skill');
      fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
      const skillMd = '---\nname: guarded-skill\ndescription: Has supporting files\n---\n\nbody\n';
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillMd, 'utf8');
      fs.writeFileSync(path.join(skillDir, 'references', 'keep.md'), 'keep me', 'utf8');

      expect(() => updateSkill('guarded-skill', {
        instructions: 'x'.repeat(MD_FILE_MAX_BYTES + 1),
        supportingFiles: [
          { path: 'references/keep.md', delete: true },
          { path: 'references/new.md', content: 'new' },
        ],
      }, dir)).toThrow(expect.objectContaining({ code: 'ERR_MD_FILE_TOO_LARGE' }));

      expect(fs.readFileSync(path.join(skillDir, 'references', 'keep.md'), 'utf8')).toBe('keep me');
      expect(fs.existsSync(path.join(skillDir, 'references', 'new.md'))).toBe(false);
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(skillMd);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('VS Code skill supporting-file sink containment (#2304)', () => {
  // Oracle: escaping symlinks raise EACCES and leave outside files unchanged.
  const withFixture = (run) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-sink-containment-'));
    try {
      const skillDir = path.join(dir, 'skills', 'sink-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: sink-skill\n---\n\nbody\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'secret.txt'), 'outside-secret', 'utf8');
      return run(dir, skillDir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const expectEacces = (fn) => {
    try {
      fn();
    } catch (error) {
      expect(error.code).toBe('EACCES');
      return;
    }
    throw new Error('expected an EACCES refusal');
  };

  test('refuses escaping final and intermediate symlinks for reads, writes, and deletes', () => {
    withFixture((dir, skillDir) => {
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'nested.txt'), 'outside-content');
      const fileLink = path.join(skillDir, 'secret-link.txt');
      const dirLink = path.join(skillDir, 'outside-link');
      fs.symlinkSync(path.join(dir, 'secret.txt'), fileLink, process.platform === 'win32' ? 'file' : undefined);
      fs.symlinkSync(outside, dirLink, process.platform === 'win32' ? 'junction' : 'dir');

      expectEacces(() => readSkillSupportingFile(skillDir, 'secret-link.txt'));
      expectEacces(() => readSkillSupportingFile(skillDir, 'outside-link/nested.txt'));
      expectEacces(() => writeSkillSupportingFile(skillDir, 'secret-link.txt', 'overwrite'));
      expectEacces(() => writeSkillSupportingFile(skillDir, 'outside-link/pwned.txt', 'pwned'));
      expectEacces(() => deleteSkillSupportingFile(skillDir, 'secret-link.txt'));
      expectEacces(() => deleteSkillSupportingFile(skillDir, 'outside-link/nested.txt'));
      expect(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8')).toBe('outside-secret');
      expect(fs.readFileSync(path.join(outside, 'nested.txt'), 'utf8')).toBe('outside-content');
      expect(fs.existsSync(path.join(outside, 'pwned.txt'))).toBe(false);
    });
  });

  test('refuses a dangling intermediate symlink before creating its target', () => {
    withFixture((dir, skillDir) => {
      const outside = path.join(dir, 'missing-outside');
      fs.symlinkSync(outside, path.join(skillDir, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');

      expectEacces(() => writeSkillSupportingFile(skillDir, 'outside-link/nested/pwned.txt', 'pwned'));
      expect(fs.existsSync(outside)).toBe(false);
    });
  });

  test('deletes an in-root final symlink without deleting its target', () => {
    withFixture((_dir, skillDir) => {
      const target = path.join(skillDir, 'target.txt');
      const link = path.join(skillDir, 'link.txt');
      fs.writeFileSync(target, 'inside-target');
      fs.symlinkSync(target, link, process.platform === 'win32' ? 'file' : undefined);

      deleteSkillSupportingFile(skillDir, 'link.txt');

      expect(fs.existsSync(link)).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('inside-target');
    });
  });

  test('refuses a link whose target climbs out via another symlink', () => {
    withFixture((dir, skillDir) => {
      // Oracle: kernel resolution resolves pivot first, so alias.txt lands on
      // the outside secret.txt; lexical normalization would judge it inside.
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(path.join(outside, 'subdir'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret');
      fs.writeFileSync(path.join(skillDir, 'secret.txt'), 'inside-secret');
      fs.symlinkSync(path.join(outside, 'subdir'), path.join(skillDir, 'pivot'), process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync('pivot/../secret.txt', path.join(skillDir, 'alias.txt'), process.platform === 'win32' ? 'file' : undefined);

      expectEacces(() => readSkillSupportingFile(skillDir, 'alias.txt'));
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside-secret');
    });
  });

  test('does not hang on a self-referential dangling symlink', () => {
    withFixture((_dir, skillDir) => {
      // Oracle: the containment walk terminates instead of expanding
      // `missing/../loop` back to the same link forever, and no content comes
      // back. The kernel resolves the link to a missing path, and this twin
      // reads a missing supporting file as null where the web twin throws, so
      // either outcome is a failed read; a hang would time the test out.
      fs.symlinkSync('missing/../loop', path.join(skillDir, 'loop'), process.platform === 'win32' ? 'file' : undefined);
      let content;
      try {
        content = readSkillSupportingFile(skillDir, 'loop');
      } catch {
        content = null;
      }
      expect(content).toBeNull();
    });
  });

  test('read refuses a ../.. escape with EACCES', () => {
    withFixture((dir, skillDir) => {
      expectEacces(() => readSkillSupportingFile(skillDir, '../../secret.txt'));
    });
  });

  test('write refuses a ../.. escape with EACCES and creates nothing outside', () => {
    withFixture((dir, skillDir) => {
      expectEacces(() => writeSkillSupportingFile(skillDir, '../../pwned.txt', 'pwned'));
      expect(fs.existsSync(path.join(dir, 'pwned.txt'))).toBe(false);
    });
  });

  test('delete refuses a ../.. escape with EACCES and removes nothing outside', () => {
    withFixture((dir, skillDir) => {
      expectEacces(() => deleteSkillSupportingFile(skillDir, '../../secret.txt'));
      expect(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8')).toBe('outside-secret');
    });
  });

  test('legitimate nested write/read/delete still work and prune only inside the skill dir', () => {
    withFixture((dir, skillDir) => {
      writeSkillSupportingFile(skillDir, 'docs/deep/guide.md', 'guide');
      expect(readSkillSupportingFile(skillDir, 'docs/deep/guide.md')).toBe('guide');
      deleteSkillSupportingFile(skillDir, 'docs/deep/guide.md');
      expect(fs.existsSync(path.join(skillDir, 'docs'))).toBe(false);
      expect(fs.existsSync(skillDir)).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8')).toBe('outside-secret');
    });
  });
});

describe('VS Code skill supporting-file atomic write (#2553)', () => {
  test('a failed replacement preserves the previous supporting file and leaves no temp file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-atomic-'));
    try {
      const skillDir = path.join(root, 'skill');
      fs.mkdirSync(skillDir, { recursive: true });
      writeSkillSupportingFile(skillDir, 'notes.txt', 'Old content');
      const renameSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('rename failed');
      });
      try {
        expect(() => writeSkillSupportingFile(skillDir, 'notes.txt', 'New content')).toThrow('rename failed');
      } finally {
        renameSpy.mockRestore();
      }
      expect(fs.readFileSync(path.join(skillDir, 'notes.txt'), 'utf8')).toBe('Old content');
      const leftovers = fs.readdirSync(skillDir).filter((name) => name.includes('.tmp-'));
      expect(leftovers).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a successful write replaces the supporting file content', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-atomic-'));
    try {
      const skillDir = path.join(root, 'skill');
      fs.mkdirSync(skillDir, { recursive: true });
      writeSkillSupportingFile(skillDir, 'notes.txt', 'First');
      writeSkillSupportingFile(skillDir, 'notes.txt', 'Second');
      expect(fs.readFileSync(path.join(skillDir, 'notes.txt'), 'utf8')).toBe('Second');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('VS Code skill supporting files', () => {
  const withSkillDir = (run) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-files-')));
    const skillDir = path.join(root, 'skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\nBody\n', 'utf8');
    try {
      run({ root, skillDir });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  test('reads, writes and deletes a nested supporting file', () => {
    withSkillDir(({ skillDir }) => {
      writeSkillSupportingFile(skillDir, 'notes/example.txt', 'hello');
      expect(readSkillSupportingFile(skillDir, 'notes/example.txt')).toBe('hello');

      deleteSkillSupportingFile(skillDir, 'notes/example.txt');
      expect(readSkillSupportingFile(skillDir, 'notes/example.txt')).toBeNull();
      expect(fs.existsSync(path.join(skillDir, 'notes'))).toBe(false);
      expect(fs.existsSync(skillDir)).toBe(true);
    });
  });

  test('keeps names that only start with two dots inside the skill directory', () => {
    withSkillDir(({ skillDir }) => {
      writeSkillSupportingFile(skillDir, '..notes.md', 'dots');
      expect(fs.readFileSync(path.join(skillDir, '..notes.md'), 'utf8')).toBe('dots');
      expect(readSkillSupportingFile(skillDir, '..notes.md')).toBe('dots');
      deleteSkillSupportingFile(skillDir, '..notes.md');
      expect(fs.existsSync(path.join(skillDir, '..notes.md'))).toBe(false);
    });
  });

  test('refuses a write or read that leaves the skill directory', () => {
    withSkillDir(({ root, skillDir }) => {
      expect(() => writeSkillSupportingFile(skillDir, '../escape.txt', 'x')).toThrow();
      expect(fs.existsSync(path.join(root, 'escape.txt'))).toBe(false);

      fs.writeFileSync(path.join(root, 'secret.txt'), 'secret', 'utf8');
      expect(() => readSkillSupportingFile(skillDir, '../secret.txt')).toThrow();
      expect(() => readSkillSupportingFile(skillDir, path.join(root, 'secret.txt'))).toThrow();
    });
  });

  test('refuses a delete that leaves the skill directory', () => {
    withSkillDir(({ root, skillDir }) => {
      const victim = path.join(root, 'victim.txt');
      fs.writeFileSync(victim, 'keep', 'utf8');

      expect(() => deleteSkillSupportingFile(skillDir, '../victim.txt')).toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
    });
  });

  // A file link needs elevation on Windows.
  test.skipIf(process.platform === 'win32')('refuses paths that leave the skill directory through a symlink', () => {
    withSkillDir(({ root, skillDir }) => {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
      fs.symlinkSync(outside, path.join(skillDir, 'linked-dir'), 'dir');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(skillDir, 'linked-file.txt'));
      fs.symlinkSync(path.join(outside, 'missing.txt'), path.join(skillDir, 'dangling.txt'));

      expect(() => readSkillSupportingFile(skillDir, 'linked-dir/secret.txt')).toThrow();
      expect(() => readSkillSupportingFile(skillDir, 'linked-file.txt')).toThrow();
      expect(() => writeSkillSupportingFile(skillDir, 'linked-file.txt', 'overwritten')).toThrow();
      expect(() => writeSkillSupportingFile(skillDir, 'linked-dir/new/escape.txt', 'x')).toThrow();
      expect(() => writeSkillSupportingFile(skillDir, 'dangling.txt', 'x')).toThrow();
      expect(() => deleteSkillSupportingFile(skillDir, 'linked-dir/secret.txt')).toThrow();

      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret');
      expect(fs.readdirSync(outside).sort()).toEqual(['secret.txt']);
    });
  });
});

describe('VS Code skill supporting files in create and update', () => {
  const withProject = (run) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-vscode-skill-batch-')));
    try {
      run({ root });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  test('a create with an escaping supporting file leaves no skill behind', () => {
    withProject(({ root }) => {
      expect(() => createSkill('escape-create', {
        description: 'demo',
        instructions: 'Body',
        supportingFiles: [
          { path: 'ok.txt', content: 'ok' },
          { path: '../../escape.txt', content: 'x' },
        ],
      }, root, 'project')).toThrow();

      expect(fs.existsSync(path.join(root, '.opencode', 'skills', 'escape-create'))).toBe(false);
      expect(fs.existsSync(path.join(root, '.opencode', 'escape.txt'))).toBe(false);
    });
  });

  test('a create whose supporting files collide leaves no skill behind', () => {
    withProject(({ root }) => {
      expect(() => createSkill('collide-create', {
        description: 'demo',
        instructions: 'Body',
        supportingFiles: [
          { path: 'notes', content: 'file' },
          { path: 'notes/example.txt', content: 'nested' },
        ],
      }, root, 'project')).toThrow();

      expect(fs.existsSync(path.join(root, '.opencode', 'skills', 'collide-create'))).toBe(false);
    });
  });

  test('an update with an escaping supporting file changes nothing', () => {
    withProject(({ root }) => {
      createSkill('escape-update', {
        description: 'before',
        instructions: 'Body',
        supportingFiles: [{ path: 'keep.txt', content: 'keep' }],
      }, root, 'project');
      const skillDir = path.join(root, '.opencode', 'skills', 'escape-update');
      const skillMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

      expect(() => updateSkill('escape-update', {
        description: 'after',
        supportingFiles: [
          { path: 'keep.txt', delete: true },
          { path: 'new.txt', content: 'new' },
          { path: '../outside.txt', content: 'x' },
        ],
      }, root)).toThrow();

      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(skillMd);
      expect(fs.readFileSync(path.join(skillDir, 'keep.txt'), 'utf8')).toBe('keep');
      expect(fs.existsSync(path.join(skillDir, 'new.txt'))).toBe(false);
      expect(fs.existsSync(path.join(root, '.opencode', 'skills', 'outside.txt'))).toBe(false);
    });
  });
});
