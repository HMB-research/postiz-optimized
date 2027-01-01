import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishEvent } from './form.mjs';

const BASE_EVENT = {
  pageName: 'Acme Events',
  name: 'Tallinn Demo Night',
  start: '2027-01-15T19:00',
  end: '2027-01-15T22:00',
  timezone: 'Europe/Tallinn',
  location: 'Raekoja plats 1, Tallinn',
  description: 'Line one\nLine two',
};

function matchesName(text, matcher) {
  if (matcher === undefined) return true;
  if (matcher instanceof RegExp) return matcher.test(text);
  return text.toLowerCase().includes(String(matcher).toLowerCase());
}

/**
 * Lightweight in-memory Playwright Page/Locator simulation modeling the
 * English Facebook Page /events/create/ workflow with zero external browser.
 */
function createMockFbPage(options = {}) {
  const state = {
    url: 'about:blank',
    hostText: options.hostText ?? 'Event by Acme Events',
    formatOpen: false,
    formatValue: options.formatValue ?? 'Is it in person or virtual?',
    eventName: '',
    startDate: 'Jan 1, 2027',
    startTime: '6:00 PM',
    endExpanded: Boolean(options.endExpanded),
    endDate: '',
    endTime: '',
    tzText: options.tzText ?? 'GMT-5 America/New_York',
    tzCollapsedText: options.tzCollapsedText ?? null,
    tzOpen: false,
    tzSearch: '',
    tzOptions: options.tzOptions ?? [
      '(GMT-05:00) New York',
      '(GMT+02:00) Helsinki',
      '(GMT+02:00) Tallinn',
      '(GMT+09:00) Tokyo',
    ],
    location: '',
    locationOpen: false,
    locationOptions: options.locationOptions ?? [
      'Raekoja plats 1, Tallinn, Estonia',
      'Other Venue, Tartu, Estonia',
    ],
    description: '',
    descriptionContentEditable: Boolean(options.descriptionContentEditable),
    settingsExpanded: Boolean(options.settingsExpanded),
    ticketSupported: options.ticketSupported ?? true,
    ticketUrl: '',
    hasInlineFileInput: options.hasInlineFileInput ?? true,
    coverFiles: [],
    coverPreview: false,
    coverUploadError: options.coverUploadError ?? null,
    alerts: [...(options.alerts ?? [])],
    submitEnabled: options.submitEnabled ?? true,
    submitClicks: 0,
    submitHandler: options.submitHandler ?? null,
    onGotoUrl: options.onGotoUrl ?? 'https://www.facebook.com/events/create/',
    onFillStartTime: options.onFillStartTime ?? null,
    pendingFileChooser: null,
    actionLog: [],
  };

  function getNodes() {
    const nodes = [];
    const onCreate = state.url.includes('/events/create');
    if (!onCreate) return nodes;

    if (state.hostText !== null) {
      nodes.push({
        role: 'button',
        name: state.hostText,
        text: state.hostText,
        visible: true,
        enabled: true,
        click: async () => {
          state.actionLog.push('click:host');
        },
      });
    }

    if (state.formatValue !== null) {
      nodes.push({
        role: 'combobox',
        name: 'Is it in person or virtual?',
        text: state.formatValue,
        visible: true,
        enabled: true,
        click: async () => {
          state.formatOpen = true;
        },
      });
      if (state.formatOpen) {
        for (const opt of ['In person', 'Virtual']) {
          nodes.push({
            role: 'option',
            name: opt,
            text: opt,
            visible: true,
            enabled: true,
            click: async () => {
              state.formatValue = opt;
              state.formatOpen = false;
              state.actionLog.push(`format:${opt}`);
            },
          });
        }
      }
    }

    nodes.push({
      role: 'textbox',
      name: 'Event name',
      label: 'Event name',
      value: state.eventName,
      type: 'text',
      visible: true,
      enabled: true,
      fill: async (val) => {
        state.eventName = val;
        state.actionLog.push(`fill:name:${val}`);
      },
      press: async () => {},
    });

    nodes.push({
      role: 'textbox',
      name: 'Start date',
      label: 'Start date',
      value: state.startDate,
      type: options.nativeDateInputs ? 'date' : 'text',
      visible: true,
      enabled: true,
      fill: async (val) => {
        state.startDate = val;
      },
      press: async () => {},
    });

    nodes.push({
      role: 'combobox',
      name: 'Start time',
      label: 'Start time',
      value: state.startTime,
      type: options.nativeDateInputs ? 'time' : 'text',
      visible: true,
      enabled: true,
      fill: async (val) => {
        state.startTime = state.onFillStartTime ? state.onFillStartTime(val) : val;
      },
      press: async () => {},
    });

    if (!state.endExpanded) {
      nodes.push({
        role: 'button',
        name: '+ End date and time',
        text: '+ End date and time',
        visible: true,
        enabled: true,
        click: async () => {
          state.endExpanded = true;
          state.actionLog.push('expand:end');
        },
      });
    } else {
      nodes.push({
        role: 'textbox',
        name: 'End date',
        label: 'End date',
        value: state.endDate,
        type: options.nativeDateInputs ? 'date' : 'text',
        visible: true,
        enabled: true,
        fill: async (val) => {
          state.endDate = val;
        },
        press: async () => {},
      });
      nodes.push({
        role: 'combobox',
        name: 'End time',
        label: 'End time',
        value: state.endTime,
        type: options.nativeDateInputs ? 'time' : 'text',
        visible: true,
        enabled: true,
        fill: async (val) => {
          state.endTime = val;
        },
        press: async () => {},
      });
    }

    if (state.tzText !== null) {
      nodes.push({
        role: 'button',
        name: `Time zone ${state.tzText}`,
        text: state.tzText,
        visible: true,
        enabled: true,
        click: async () => {
          state.tzOpen = true;
        },
      });
    }

    if (state.tzOpen) {
      nodes.push({
        role: 'textbox',
        inDialog: true,
        name: 'Search time zone',
        placeholder: 'Search time zone',
        value: state.tzSearch,
        visible: true,
        enabled: true,
        fill: async (val) => {
          state.tzSearch = val;
        },
      });
      const filtered = state.tzOptions.filter((opt) =>
        opt.toLowerCase().includes(state.tzSearch.trim().toLowerCase())
      );
      for (const opt of filtered) {
        nodes.push({
          role: 'option',
          inDialog: true,
          name: opt,
          text: opt,
          visible: true,
          enabled: true,
          click: async () => {
            state.tzText = state.tzCollapsedText ?? opt;
            state.tzOpen = false;
            state.actionLog.push(`tz:${opt}`);
          },
        });
      }
    }

    if (state.formatValue === 'In person' || options.alwaysShowLocation) {
      nodes.push({
        role: 'combobox',
        name: 'Location',
        label: 'Location',
        value: state.location,
        type: 'text',
        visible: true,
        enabled: true,
        fill: async (val) => {
          state.location = val;
          state.locationOpen = state.locationOptions.length > 0;
        },
        press: async () => {
          state.locationOpen = false;
        },
      });
      if (state.locationOpen) {
        nodes.push({
          role: 'listbox',
          visible: true,
          enabled: true,
        });
        for (const opt of state.locationOptions) {
          nodes.push({
            role: 'option',
            inListbox: true,
            name: opt,
            text: opt,
            visible: true,
            enabled: true,
            click: async () => {
              state.location = opt;
              state.locationOpen = false;
              state.actionLog.push(`location:${opt}`);
            },
          });
        }
      }
    }

    nodes.push({
      role: 'textbox',
      name: 'What are the details?',
      label: 'What are the details?',
      value: state.descriptionContentEditable ? undefined : state.description,
      text: state.description,
      tagName: state.descriptionContentEditable ? 'DIV' : 'TEXTAREA',
      contentEditable: state.descriptionContentEditable ? 'true' : null,
      visible: true,
      enabled: true,
      click: async () => {},
      fill: async (val) => {
        state.description = val;
      },
    });

    if (!state.settingsExpanded) {
      nodes.push({
        role: 'button',
        name: 'Additional settings',
        text: 'Additional settings',
        visible: true,
        enabled: true,
        click: async () => {
          state.settingsExpanded = true;
        },
      });
    } else if (state.ticketSupported) {
      nodes.push({
        role: 'textbox',
        name: 'Ticket link',
        label: 'Ticket link',
        value: state.ticketUrl,
        type: 'url',
        visible: true,
        enabled: true,
        fill: async (val) => {
          state.ticketUrl = val;
        },
      });
    }

    const attachCover = async (file) => {
      state.coverFiles = [file];
      if (state.coverUploadError) {
        state.alerts.push(state.coverUploadError);
      } else {
        state.coverPreview = true;
      }
      state.actionLog.push(`cover:${file.name}`);
    };

    if (state.hasInlineFileInput) {
      nodes.push({
        tagName: 'INPUT',
        type: 'file',
        accept: 'image/*',
        selectorMatch: 'input[type="file"]',
        visible: false,
        enabled: true,
        files: state.coverFiles,
        setInputFiles: attachCover,
      });
    } else {
      nodes.push({
        role: 'button',
        name: 'Upload cover photo',
        text: 'Upload cover photo',
        visible: true,
        enabled: true,
        click: async () => {
          if (state.pendingFileChooser) {
            state.pendingFileChooser({ setFiles: attachCover });
            state.pendingFileChooser = null;
          }
        },
      });
    }

    if (state.coverPreview) {
      nodes.push({
        role: 'button',
        name: 'Remove photo',
        text: 'Remove photo',
        visible: true,
        enabled: true,
        click: async () => {
          state.coverPreview = false;
        },
      });
    }

    for (const msg of state.alerts) {
      nodes.push({
        role: 'alert',
        text: msg,
        visible: true,
        enabled: true,
      });
    }

    nodes.push({
      role: 'button',
      name: 'Create event',
      text: 'Create event',
      visible: true,
      enabled: state.submitEnabled,
      click: async () => {
        state.submitClicks += 1;
        state.actionLog.push('click:submit');
        if (state.submitHandler) {
          await state.submitHandler(state);
        } else {
          state.url =
            'https://www.facebook.com/events/123456789012345/?active_tab=about';
        }
      },
    });

    return nodes;
  }

  function makeLocator(queryFn, index = null) {
    const resolve = () => queryFn(getNodes());
    const single = () => {
      const items = resolve();
      if (index !== null) {
        if (!items[index]) throw new Error('Mock locator index out of bounds');
        return items[index];
      }
      if (items.length !== 1) {
        throw new Error(`Strict mode violation: matched ${items.length} elements`);
      }
      return items[0];
    };

    return {
      count: async () => resolve().length,
      nth: (i) => makeLocator(queryFn, i),
      first: () => makeLocator(queryFn, 0),
      filter: ({ visible }) => makeLocator((all) => queryFn(all).filter((n) => n.visible === visible)),
      getByRole: (role, opts = {}) =>
        makeLocator((all) => {
          const scope = resolve();
          return all.filter((n) => {
            if (scope.some((s) => s.role === 'listbox') && role === 'option') {
              return n.role === 'option' && n.inListbox;
            }
            if (scope.some((s) => s.role === 'dialog') && opts.name === undefined) {
              return n.role === role && n.inDialog;
            }
            return n.role === role && matchesName(n.name ?? n.text ?? '', opts.name);
          });
        }),
      isVisible: async () => {
        const items = resolve();
        if (index !== null) return Boolean(items[index]?.visible);
        if (items.length > 1) throw new Error('Strict mode violation in isVisible');
        return Boolean(items[0]?.visible);
      },
      isEnabled: async () => Boolean(single().enabled),
      getAttribute: async (attr) => {
        const node = single();
        if (attr === 'type') return node.type ?? null;
        if (attr === 'contenteditable') return node.contentEditable ?? null;
        return node[attr] ?? null;
      },
      inputValue: async () => {
        const node = single();
        if (node.contentEditable === 'true') {
          throw new Error('inputValue() is not supported on contenteditable elements');
        }
        return node.value ?? '';
      },
      innerText: async () => {
        const node = single();
        return node.text ?? node.value ?? '';
      },
      textContent: async () => {
        const node = single();
        return node.text ?? node.value ?? '';
      },
      evaluate: async (fn) => {
        const node = single();
        return fn({
          tagName: node.tagName ?? (node.value !== undefined ? 'INPUT' : 'DIV'),
          value: node.value,
          innerText: node.text ?? node.value ?? '',
          textContent: node.text ?? node.value ?? '',
          files: node.files ?? [],
        });
      },
      fill: async (val) => {
        const node = single();
        if (!node.fill) throw new Error('Node is not fillable');
        await node.fill(val);
      },
      press: async (key) => {
        const node = single();
        if (node.press) await node.press(key);
      },
      click: async () => {
        const node = single();
        if (!node.click) throw new Error('Node is not clickable');
        await node.click();
      },
      setInputFiles: async (file) => {
        const node = single();
        if (!node.setInputFiles) throw new Error('Node does not accept files');
        await node.setInputFiles(file);
      },
      waitFor: async ({ state: waitState }) => {
        const target = index !== null ? resolve()[index] : resolve()[0];
        if (waitState === 'visible' && !target?.visible) {
          throw new Error('Element not visible');
        }
      },
    };
  }

  const page = {
    state,
    url: () => state.url,
    goto: async (url) => {
      assert.equal(url, 'https://www.facebook.com/events/create/');
      state.url = state.onGotoUrl;
      state.actionLog.push(`goto:${state.url}`);
    },
    getByRole: (role, opts = {}) =>
      makeLocator((all) => {
        if (role === 'dialog') return [{ role: 'dialog', visible: state.tzOpen }];
        return all.filter(
          (n) => n.role === role && matchesName(n.name ?? n.text ?? '', opts.name)
        );
      }),
    getByLabel: (matcher) =>
      makeLocator((all) => all.filter((n) => n.label && matchesName(n.label, matcher))),
    getByPlaceholder: (matcher) =>
      makeLocator((all) =>
        all.filter((n) => n.placeholder && matchesName(n.placeholder, matcher))
      ),
    getByText: (matcher) =>
      makeLocator((all) => all.filter((n) => n.text && matchesName(n.text, matcher))),
    locator: (selector) =>
      makeLocator((all) => {
        if (selector === 'input[type="file"][accept*="image"]') {
          return all.filter(
            (n) => n.selectorMatch === 'input[type="file"]' && n.accept?.includes('image')
          );
        }
        if (selector === 'input[type="file"]') {
          return all.filter((n) => n.selectorMatch === 'input[type="file"]');
        }
        return [];
      }),
    waitForEvent: (eventName) => {
      assert.equal(eventName, 'filechooser');
      return new Promise((resolve) => {
        state.pendingFileChooser = resolve;
      });
    },
    waitForURL: async (predicate) => {
      if (!predicate(new URL(state.url))) {
        throw new Error(`Timed out waiting for URL, still at ${state.url}`);
      }
    },
  };

  return page;
}

test('publishes an in-person Page event, verifies fields, runs beforeSubmit once, and returns canonical URL', async () => {
  const page = createMockFbPage();
  let beforeSubmitCalls = 0;

  const canonical = await publishEvent(page, BASE_EVENT, async () => {
    beforeSubmitCalls += 1;
    assert.equal(page.state.submitClicks, 0);
    assert.equal(page.state.eventName, BASE_EVENT.name);
    assert.equal(page.state.location, 'Raekoja plats 1, Tallinn, Estonia');
  });

  assert.equal(canonical, 'https://www.facebook.com/events/123456789012345/');
  assert.equal(beforeSubmitCalls, 1);
  assert.equal(page.state.submitClicks, 1);
  assert.equal(page.state.endExpanded, true);
  assert.equal(page.state.tzText, '(GMT+02:00) Tallinn');
});

test('supports optional ticketUrl, inline cover photo upload, contenteditable description, and collapsed timezone label', async () => {
  const page = createMockFbPage({
    descriptionContentEditable: true,
    tzCollapsedText: 'GMT+2',
  });
  const cover = {
    name: 'cover.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  };

  const canonical = await publishEvent(
    page,
    {
      ...BASE_EVENT,
      ticketUrl: 'https://tickets.example.com/demo-night',
      cover,
    },
    async () => {
      assert.equal(page.state.ticketUrl, 'https://tickets.example.com/demo-night');
      assert.equal(page.state.coverPreview, true);
    }
  );

  assert.equal(canonical, 'https://www.facebook.com/events/123456789012345/');
  assert.equal(page.state.submitClicks, 1);
  assert.equal(page.state.coverFiles[0].name, 'cover.png');
});

test('uploads cover photo via filechooser when no inline file input exists', async () => {
  const page = createMockFbPage({ hasInlineFileInput: false });
  const cover = {
    name: 'banner.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  };

  const canonical = await publishEvent(page, { ...BASE_EVENT, cover }, async () => {});
  assert.equal(canonical, 'https://www.facebook.com/events/123456789012345/');
  assert.equal(page.state.coverFiles[0].name, 'banner.jpg');
});

test('fails closed on auth redirect without calling beforeSubmit or clicking submit', async () => {
  const page = createMockFbPage({
    onGotoUrl: 'https://www.facebook.com/login/?next=%2Fevents%2Fcreate%2F',
  });
  let called = false;

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {
      called = true;
    }),
    (err) => err.code === 'FB_AUTH_REQUIRED'
  );
  assert.equal(called, false);
  assert.equal(page.state.submitClicks, 0);
});

test('fails closed on host Page mismatch including prefix spoof', async () => {
  const page = createMockFbPage({ hostText: 'Event by Acme Events Studio' });
  let called = false;

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {
      called = true;
    }),
    (err) => err.code === 'FB_HOST_MISMATCH'
  );
  assert.equal(called, false);
  assert.equal(page.state.submitClicks, 0);
  assert.equal(page.state.eventName, '');
});

test('fails closed when requested time zone has no matching picker option', async () => {
  const page = createMockFbPage({
    tzOptions: ['(GMT-05:00) New York', '(GMT+02:00) Helsinki'],
  });
  let called = false;

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {
      called = true;
    }),
    (err) => err.code === 'FB_TIMEZONE_MISMATCH'
  );
  assert.equal(called, false);
  assert.equal(page.state.submitClicks, 0);
});

test('fails closed on readback drift when Facebook overwrites start time', async () => {
  const page = createMockFbPage({
    onFillStartTime: () => '8:00 PM',
  });
  let called = false;

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {
      called = true;
    }),
    (err) => err.code === 'FB_READBACK_MISMATCH'
  );
  assert.equal(called, false);
  assert.equal(page.state.submitClicks, 0);
});

test('fails closed when location suggestions do not match requested location', async () => {
  const page = createMockFbPage({
    locationOptions: ['Completely Different Venue, Tartu'],
  });

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {}),
    (err) => err.code === 'FB_LOCATION_MISMATCH'
  );
  assert.equal(page.state.submitClicks, 0);
});

test('fails closed when cover upload reports an error or ticket field is missing', async () => {
  const coverPage = createMockFbPage({
    coverUploadError: 'Photo upload failed: image is too small',
  });
  await assert.rejects(
    publishEvent(
      coverPage,
      {
        ...BASE_EVENT,
        cover: {
          name: 'tiny.png',
          mimeType: 'image/png',
          buffer: Buffer.from([1, 2, 3]),
        },
      },
      async () => {}
    ),
    (err) => err.code === 'FB_COVER_UPLOAD_FAILED'
  );
  assert.equal(coverPage.state.submitClicks, 0);

  const ticketPage = createMockFbPage({ ticketSupported: false });
  await assert.rejects(
    publishEvent(
      ticketPage,
      { ...BASE_EVENT, ticketUrl: 'https://tickets.example.com/x' },
      async () => {}
    ),
    (err) => err.code === 'FB_TICKET_FIELD_MISSING'
  );
  assert.equal(ticketPage.state.submitClicks, 0);
});

test('fails closed when form shows a validation alert', async () => {
  const page = createMockFbPage({
    alerts: ['Please enter a valid venue address'],
  });

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {}),
    (err) => err.code === 'FB_FORM_ALERT'
  );
  assert.equal(page.state.submitClicks, 0);
});

test('does not click submit when beforeSubmit throws', async () => {
  const page = createMockFbPage();
  const sentinel = new Error('idempotency reservation failed');

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {
      throw sentinel;
    }),
    (err) => err === sentinel
  );
  assert.equal(page.state.submitClicks, 0);
});

test('clicks strictly once and marks error submitted=true when confirmation URL is invalid', async () => {
  const page = createMockFbPage({
    submitHandler: async (s) => {
      s.url = 'https://www.facebook.com/events/your-events/';
    },
  });

  await assert.rejects(
    publishEvent(page, BASE_EVENT, async () => {}),
    (err) => err.code === 'FB_CONFIRMATION_FAILED' && err.submitted === true
  );
  assert.equal(page.state.submitClicks, 1);

  const throwPage = createMockFbPage({
    submitHandler: async () => {
      throw new Error('network disconnect during click');
    },
  });

  await assert.rejects(
    publishEvent(throwPage, BASE_EVENT, async () => {}),
    (err) => err.code === 'FB_SUBMIT_UNCERTAIN' && err.submitted === true
  );
  assert.equal(throwPage.state.submitClicks, 1);
});

test('rejects invalid inputs before navigating', async () => {
  const page = createMockFbPage();

  await assert.rejects(
    publishEvent(page, BASE_EVENT, null),
    (err) => err.code === 'FB_INVALID_INPUT'
  );
  await assert.rejects(
    publishEvent(page, { ...BASE_EVENT, end: '2027-01-15T18:00' }, async () => {}),
    (err) => err.code === 'FB_INVALID_INPUT'
  );
  await assert.rejects(
    publishEvent(page, { ...BASE_EVENT, timezone: 'Mars/Olympus' }, async () => {}),
    (err) => err.code === 'FB_INVALID_INPUT'
  );
  await assert.rejects(
    publishEvent(page, { ...BASE_EVENT, ticketUrl: 'javascript:alert(1)' }, async () => {}),
    (err) => err.code === 'FB_INVALID_INPUT'
  );
  assert.equal(page.state.actionLog.length, 0);
});

test('ambiguous venues cannot silently select the first suggestion', async () => {
  const page = createMockFbPage({
    locationOptions: ['Town Hall, Tallinn', 'Town Hall, Tartu'],
  });
  await assert.rejects(
    publishEvent(page, { ...BASE_EVENT, location: 'Town Hall' }, assert.fail),
    (err) => err.code === 'FB_LOCATION_MISMATCH'
  );
  assert.equal(page.state.submitClicks, 0);
});
