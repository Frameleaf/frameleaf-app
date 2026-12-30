import { mount } from 'svelte';
import Capture from './Capture.svelte';
import './style.css';
import './theme';
mount(Capture, { target: document.getElementById('app')! });
