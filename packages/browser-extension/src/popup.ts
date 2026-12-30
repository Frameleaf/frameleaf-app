import { mount } from 'svelte';
import Popup from './Popup.svelte';
import './style.css';
import './theme';
mount(Popup, { target: document.getElementById('app')! });
